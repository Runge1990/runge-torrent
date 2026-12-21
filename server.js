/**
 * Runge Torrent 服务端
 * 纯 JS 实现（Express + WebTorrent），无原生模块，整个文件夹拷走即可运行。
 * 提供：磁力/种子任务管理、真实 BT 下载、边下边播（HTTP Range 流）、字幕转换、ffmpeg 兼容转码。
 * 仅监听 127.0.0.1，只服务本机界面。
 */
import express from 'express';
import WebTorrent from 'webtorrent';
import FSChunkStore from 'fs-chunk-store';
import parseTorrent from 'parse-torrent';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** 版本号直接取 package.json，避免界面显示与包版本不一致 */
const APP_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

/**
 * 关键防护：bittorrent-tracker 的 HTTP announce 超时后会 AbortController.abort()，
 * 抛出的 AbortError 没人接，Node 22 默认直接退出整个进程 ——
 * 表现就是「下载中途突然全没了」。这里兜住，绝不让服务因为单个 Tracker 挂掉。
 */
process.on('uncaughtException', (err) => {
  console.error('[uncaught]', err?.stack || err?.message || String(err));
});
process.on('unhandledRejection', (err) => {
  console.error('[unhandled]', err?.stack || err?.message || String(err));
});

const DATA_DIR = path.join(__dirname, 'data');
const DEFAULT_DOWNLOAD = path.join(__dirname, 'downloads');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(DEFAULT_DOWNLOAD, { recursive: true });

const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const STATE_FILE = path.join(DATA_DIR, 'state.json');

/* ---------------- 配置与状态 ---------------- */
const DEFAULT_CONFIG = {
  downloadPath: DEFAULT_DOWNLOAD,
  port: 7777,
  downloadLimitKB: 0, // 0 = 不限速
  uploadLimitKB: 0,
  ffmpegPath: '',
  sequential: true, // 顺序下载，边下边播更顺
  extraTrackers: '', // 用户自定义 Tracker，逗号或换行分隔
};

/**
 * 内置公共 Tracker 池。
 * 磁力链接上的 tracker 经常全是 UDP / WSS，在国内网络容易被封，导致「一直获取元数据」；
 * 这里补一批可直连的 HTTP(S) tracker，连通率明显提高（实测下载速度可到 1.5-2.5 MB/s）。
 */
const PUBLIC_TRACKERS = [
  'http://tracker.opentrackr.org:1337/announce',
  'https://tracker.opentrackr.org:443/announce',
  'udp://tracker.opentrackr.org:1337/announce',
  'http://open.tracker.cl:1337/announce',
  'https://tracker.zhuqiy.com:443/announce',
  'http://bttracker.debian.org:6969/announce',
  'http://bt.okmp3.ru:2710/announce',
  'https://tracker.tamersunion.org:443/announce',
  'http://tracker.files.fm:6969/announce',
  'https://tracker.foreverpirates.co:443/announce',
  'http://tracker.bt4g.com:2095/announce',
  'http://open.acgtracker.com:1096/announce',
  'https://tracker.gbitt.info:443/announce',
  'udp://open.demonii.com:1337/announce',
  'udp://tracker.openbittorrent.com:6969/announce',
  'udp://explodie.org:6969/announce',
  'wss://tracker.openwebtorrent.com',
  'wss://tracker.btorrent.xyz',
];

/**
 * 公开的 .torrent 元数据缓存站：直接按 info hash 取种子（有缓存时 1 秒内拿到文件清单，
 * 完全绕过 DHT / Tracker 拿不到元数据的问题）。
 */
const METADATA_CACHES = [
  // itorrents.net 自己也在跑 DHT：本地没有缓存时它会去现取一次再回包（实测 20~30 秒能拿到真种子）
  { build: (h) => `https://itorrents.net/torrent/${h.toUpperCase()}.torrent`, timeout: 45000 },
  { build: (h) => `https://itorrents.org/torrent/${h.toUpperCase()}.torrent`, timeout: 9000 },
  { build: (h) => `http://btcache.me/torrent/${h.toUpperCase()}`, timeout: 9000 },
  { build: (h) => `https://torrage.info/torrent.php?h=${h.toUpperCase()}`, timeout: 9000 },
];

/** 种子里必须真的有 info 字典才算有效（btcache 这类站点经常回 HTML 错误页） */
const looksLikeTorrent = (buf) =>
  Buffer.isBuffer(buf) && buf.length > 80 && buf[0] === 0x64 && buf.includes(Buffer.from('4:info'));

const TORRENT_CACHE_DIR = path.join(DATA_DIR, 'torrent-cache');
fs.mkdirSync(TORRENT_CACHE_DIR, { recursive: true });
const torrentCachePath = (h) => path.join(TORRENT_CACHE_DIR, `${String(h).toLowerCase()}.torrent`);

function readTorrentCache(infoHash) {
  if (!infoHash || infoHash.length !== 40) return null;
  try {
    const buf = fs.readFileSync(torrentCachePath(infoHash));
    return looksLikeTorrent(buf) ? buf : null;
  } catch {
    return null;
  }
}

function writeTorrentCache(infoHash, buf) {
  try {
    if (!looksLikeTorrent(buf)) return;
    fs.writeFileSync(torrentCachePath(infoHash), buf);
  } catch {}
}

/** 用自带 bdecode 从 .torrent 里读文件清单（比 parse-torrent 稳，单文件/多文件都能处理） */
function filesFromTorrent(buf) {
  try {
    const [dict] = bdecode(buf);
    const info = dict?.info;
    if (!info) return { name: '', files: [] };
    const name = info.name ? info.name.toString('utf8') : '';
    const str = (b) => (Buffer.isBuffer(b) ? b.toString('utf8') : String(b ?? ''));
    if (Array.isArray(info.files) && info.files.length) {
      const files = info.files.map((f) => {
        const segs = (f.path || []).map(str).filter(Boolean);
        return { path: [name, ...segs].filter(Boolean).join('/'), length: Number(f.length) || 0 };
      });
      return { name, files };
    }
    if (info.length) return { name, files: [{ path: name, length: Number(info.length) || 0 }] };
    return { name, files: [] };
  } catch {
    return { name: '', files: [] };
  }
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  try {
    fs.writeFileSync(file + '.tmp', JSON.stringify(data, null, 2));
    fs.renameSync(file + '.tmp', file);
  } catch (err) {
    console.error('[warn] 写入失败', file, err.message);
  }
}

let config = { ...DEFAULT_CONFIG, ...readJson(CONFIG_FILE, {}) };
if (!config.downloadPath || typeof config.downloadPath !== 'string') config.downloadPath = DEFAULT_DOWNLOAD;
if (!fs.existsSync(config.downloadPath)) {
  try {
    fs.mkdirSync(config.downloadPath, { recursive: true });
  } catch {
    config.downloadPath = DEFAULT_DOWNLOAD;
  }
}

/** 持久化任务：{ infoHash, magnet, name, addedAt, paused } */
let state = readJson(STATE_FILE, { torrents: [] });
if (!Array.isArray(state.torrents)) state.torrents = [];

const records = new Map(); // infoHash -> record（含运行时 torrent）
let saveTimer = null;
let allowEmptyWrite = false;
function saveState() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    // 防御：内存里没任务时不要把磁盘上已有的任务表清空（多进程/异常退出时曾出现）；
    // 用户主动删掉最后一个任务时 allowEmptyWrite 为 true，正常写入空表。
    if (records.size === 0 && !allowEmptyWrite) {
      const disk = readJson(STATE_FILE, { torrents: [] });
      if (Array.isArray(disk.torrents) && disk.torrents.length) return;
    }
    allowEmptyWrite = false;
    const out = {
      torrents: [...records.values()]
        .filter((r) => !r.ephemeral)
        .map((r) => ({
          infoHash: r.infoHash,
          magnet: r.magnet,
          name: r.name,
          addedAt: r.addedAt,
          paused: !!r.paused,
          path: r.path || '',
        })),
    };
    writeJson(STATE_FILE, out);
  }, 400);
}

/* ---------------- WebTorrent 客户端 ---------------- */
function trackerList() {
  const extra = String(config.extraTrackers || '')
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => /^(udp|http|https|wss):\/\//i.test(s));
  return [...new Set([...extra, ...PUBLIC_TRACKERS])];
}

const client = new WebTorrent({
  maxConns: 220,
  /**
   * 关键：关掉 uTP，只走 TCP。
   * WebTorrent 默认对 DHT/Tracker 拿到的节点先试 uTP，国内网络普遍被丢包，
   * 每次要等 5 秒才回退到 TCP —— 表现就是「一直 0 节点、下载不动」。
   */
  utp: false,
  // 客户端级默认 tracker：所有非私有种子都会自动并上这批地址
  tracker: { announce: trackerList() },
});
/**
 * 强制走磁盘存储。
 * WebTorrent v3 在某些情况下会退回内存 chunk store：进度条照走、界面显示“已完成”，
 * 但下载目录里全是 0 字节空文件——用户看到的就是「下载不了」。
 * 这里显式指定 fs-chunk-store，确保每一块数据都真正写到硬盘。
 */
function addToClient(source, opts = {}) {
  return client.add(source, { store: FSChunkStore, ...opts });
}
client.on('error', (err) => console.error('[client error]', err.message || err));

const MEDIA_EXT = new Set([
  '.mp4', '.m4v', '.mkv', '.webm', '.mov', '.avi', '.ts', '.m2ts', '.flv', '.wmv', '.mpg', '.mpeg', '.ogv',
]);
const AUDIO_EXT = new Set(['.mp3', '.flac', '.aac', '.m4a', '.ogg', '.opus', '.wav', '.ape']);
const IMG_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const SUB_EXT = new Set(['.srt', '.vtt', '.ass', '.ssa']);

const extOf = (name = '') => path.extname(name).toLowerCase();

const MIME = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mkv': 'video/x-matroska', '.webm': 'video/webm',
  '.mov': 'video/quicktime', '.avi': 'video/x-msvideo', '.ts': 'video/mp2t', '.m2ts': 'video/mp2t',
  '.flv': 'video/x-flv', '.wmv': 'video/x-ms-wmv', '.mpg': 'video/mpeg', '.mpeg': 'video/mpeg',
  '.mp3': 'audio/mpeg', '.flac': 'audio/flac', '.aac': 'audio/aac', '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.wav': 'audio/wav', '.ogv': 'video/ogg',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
};

/* ---------------- 任务辅助 ---------------- */
function nameFromMagnet(magnet) {
  try {
    const m = /[?&]dn=([^&]+)/.exec(String(magnet));
    if (m) return decodeURIComponent(m[1].replace(/\+/g, ' '));
    const bt = /xt=urn:btih:([a-zA-Z0-9]+)/.exec(String(magnet));
    return bt ? '磁力任务 ' + bt[1].slice(0, 8).toUpperCase() : '新任务';
  } catch {
    return '新任务';
  }
}

function infoHashFromMagnet(magnet) {
  const m = /xt=urn:btih:([a-zA-Z0-9]+)/i.exec(String(magnet));
  if (!m) return null;
  let h = m[1];
  if (h.length === 40) return h.toLowerCase();
  // base32 -> hex
  try {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = '';
    for (const ch of h.toUpperCase()) {
      const v = alphabet.indexOf(ch);
      if (v < 0) return h.toLowerCase();
      bits += v.toString(2).padStart(5, '0');
    }
    let hex = '';
    for (let i = 0; i + 4 <= bits.length; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
    return hex.slice(0, 40);
  } catch {
    return h.toLowerCase();
  }
}

/**
 * 识别各种粘贴进来的磁力文本：
 * - 纯 magnet 链接（dn 在前、xt 在后也行）
 * - 40 位 hex / 32 位 base32 的裸 info hash
 * - 一段话里夹着的 magnet（自动截取）
 * - HTML 转义（&amp;）、全角符号、引号、换行、多余空格
 * - 结尾多余标点
 */
function magnetify(input) {
  let raw = String(input || '')
    .replace(/[\u200b-\u200f\uFEFF]/g, '')
    .replace(/&amp;/gi, '&')
    .replace(/[“”‘’]/g, '')
    .trim();
  if (!raw) throw new Error('请输入磁力链接或 info hash');

  // 1) 文本中夹带的 magnet 链接
  const found = /magnet:\?[^\s"'<>\u4e00-\u9fa5]+/i.exec(raw);
  if (found) raw = found[0].replace(/[.,;。，；、)）》】]+$/, '');
  else raw = raw.replace(/[.,;。，；、)）》】]+$/, '');

  if (/^magnet:\?/i.test(raw)) return raw;
  // 2) 裸 hash
  if (/^[0-9a-fA-F]{40}$/.test(raw)) return `magnet:?xt=urn:btih:${raw.toLowerCase()}`;
  if (/^[A-Za-z2-7]{32}$/.test(raw)) return `magnet:?xt=urn:btih:${raw.toUpperCase()}`;
  // 3) 形如 xxx?xt=urn:btih:HASH 的残缺链接
  const hashInUrl = /urn:btih:([0-9a-zA-Z]{32,40})/i.exec(raw);
  if (hashInUrl) return `magnet:?xt=urn:btih:${hashInUrl[1]}`;
  // 4) 一段文字里的 40 位 hex hash
  const bare = /(?:^|[^0-9a-zA-Z])([0-9a-fA-F]{40})(?![0-9a-zA-Z])/.exec(raw);
  if (bare) return `magnet:?xt=urn:btih:${bare[1].toLowerCase()}`;

  throw new Error('没识别出磁力链接：请粘贴 magnet:?xt=urn:btih:… 或 40 位 info hash');
}

/**
 * 把公开 Tracker 直接写进磁力链接。
 * 很多站点给的磁力只带 udp:// 或 wss:// tracker，而本机 DHT/UDP 常被封，
 * 不补 HTTP(S) tracker 就永远收不到 metadata —— 这是「识别不了」的主因。
 */
function magnetWithTrackers(magnet) {
  const base = String(magnet || '');
  if (!/^magnet:\?/i.test(base)) return base;
  const existing = new Set(
    [...base.matchAll(/[?&]tr=([^&]+)/gi)].map((m) => {
      try {
        return decodeURIComponent(m[1]).toLowerCase();
      } catch {
        return m[1].toLowerCase();
      }
    }),
  );
  const extra = trackerList()
    .filter((t) => !existing.has(t.toLowerCase()))
    .map((t) => '&tr=' + encodeURIComponent(t))
    .join('');
  return extra ? base + extra : base;
}

/** 尝试从公开元数据缓存直接取 .torrent（多站点并发抢答，谁先给有效种子就用谁） */
async function fetchMetadataCache(infoHash, timeoutMs = 2200) {
  if (!infoHash || infoHash.length !== 40) return null;
  const attempts = METADATA_CACHES.map(async ({ build, timeout }) => {
    const ac = new AbortController();
    const budget = Math.max(1500, Math.min(timeout, Math.max(timeoutMs, timeout)));
    const timer = setTimeout(() => ac.abort(), budget);
    try {
      const r = await fetch(build(infoHash), { signal: ac.signal, redirect: 'follow' });
      if (!r.ok) throw new Error('http ' + r.status);
      const buf = Buffer.from(await r.arrayBuffer());
      if (looksLikeTorrent(buf)) {
        console.log(`[meta] 命中 ${build(infoHash)} (${buf.length} 字节)`);
        writeTorrentCache(infoHash, buf);
        return buf;
      }
      throw new Error('invalid torrent body');
    } catch (err) {
      console.log(`[meta] 失败 ${build(infoHash)} :: ${err?.name || ''} ${err?.message || err}`);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  });
  const guard = new Promise((resolve) => setTimeout(() => resolve(null), timeoutMs + 50));
  try {
    return await Promise.race([Promise.any(attempts).catch(() => null), guard]);
  } catch {
    return null;
  }
}

/* ---------------- 自己向 HTTP Tracker 拉节点（不依赖 WebTorrent 内置 tracker 逻辑） ---------------- */
const PEER_ID = Buffer.from(
  '-RT0001-' + Math.random().toString(36).slice(2, 14).padEnd(12, '0'),
).subarray(0, 20);

/** 极简 bencode 解码：只需要从 announce 响应里读到 peers */
function bdecode(buf, i = 0) {
  const c = buf[i];
  if (c === 0x69) {
    const end = buf.indexOf(0x65, i);
    return [Number(buf.toString('utf8', i + 1, end)), end + 1];
  }
  if (c === 0x6c) {
    const out = [];
    i += 1;
    while (buf[i] !== 0x65) {
      const [v, ni] = bdecode(buf, i);
      out.push(v);
      i = ni;
    }
    return [out, i + 1];
  }
  if (c === 0x64) {
    const out = {};
    i += 1;
    while (buf[i] !== 0x65) {
      const [k, ni] = bdecode(buf, i);
      i = ni;
      const [v, n2] = bdecode(buf, i);
      i = n2;
      out[Buffer.isBuffer(k) ? k.toString('utf8') : String(k)] = v;
    }
    return [out, i + 1];
  }
  const colon = buf.indexOf(0x3a, i);
  const len = Number(buf.toString('utf8', i, colon));
  const start = colon + 1;
  return [buf.subarray(start, start + len), start + len];
}

const pctEncode = (buf) =>
  [...buf].map((b) => '%' + b.toString(16).padStart(2, '0')).join('');

const compactToPeers = (buf) => {
  const peers = [];
  for (let i = 0; i + 6 <= buf.length; i += 6) {
    peers.push(`${buf[i]}.${buf[i + 1]}.${buf[i + 2]}.${buf[i + 3]}:${(buf[i + 4] << 8) | buf[i + 5]}`);
  }
  return peers;
};

const compact6ToPeers = (buf) => {
  const peers = [];
  for (let i = 0; i + 18 <= buf.length; i += 18) {
    const seg = [];
    for (let k = 0; k < 16; k += 2) seg.push(((buf[i + k] << 8) | buf[i + k + 1]).toString(16));
    peers.push(`[${seg.join(':')}]:${(buf[i + 16] << 8) | buf[i + 17]}`);
  }
  return peers;
};

/** 直接发一次 HTTP announce，返回节点地址数组 */
async function announceHttp(infoHash, tracker, timeoutMs = 6000) {
  const infoHashEnc = pctEncode(Buffer.from(infoHash, 'hex'));
  const peerIdEnc = pctEncode(PEER_ID);
  const sep = tracker.includes('?') ? '&' : '?';
  const url =
    tracker +
    sep +
    `info_hash=${infoHashEnc}&peer_id=${peerIdEnc}&port=6881&uploaded=0&downloaded=0&left=1048576&compact=1&numwant=100&event=started`;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetch(url, { signal: ac.signal, headers: { 'User-Agent': 'Transmission/4.0.5' } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const buf = Buffer.from(await r.arrayBuffer());
    const [dict] = bdecode(buf);
    const peers = [];
    if (dict && Buffer.isBuffer(dict.peers)) peers.push(...compactToPeers(dict.peers));
    else if (dict && Array.isArray(dict.peers)) {
      for (const p of dict.peers) {
        if (p && p.ip && p.port) peers.push(`${Buffer.isBuffer(p.ip) ? p.ip.toString('utf8') : p.ip}:${p.port}`);
      }
    }
    if (dict && Buffer.isBuffer(dict.peers6)) peers.push(...compact6ToPeers(dict.peers6));
    return peers;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 主动把节点灌进 torrent。
 * 本机 DHT/UDP 常被运营商封掉，磁力只带 udp tracker 时永远 0 节点——
 * 这里用纯 HTTP 挨个 announce，把拿到的 ip:port 直接 addPeer，绕开这套限制。
 */
async function injectPeers(torrent, infoHash) {
  if (!torrent || torrent.destroyed || !infoHash) return null;
  const httpTrackers = trackerList().filter((t) => /^https?:\/\//i.test(t));
  const settled = await Promise.allSettled(
    httpTrackers.map(async (t) => {
      try {
        return { tracker: t, peers: await announceHttp(infoHash, t), failed: false };
      } catch {
        return { tracker: t, peers: [], failed: true };
      }
    }),
  );
  const seen = new Set();
  const summary = [];
  for (const s of settled) {
    if (s.status === 'fulfilled') {
      const { tracker, peers, failed } = s.value;
      summary.push({
        tracker: tracker.replace(/^https?:\/\//, '').split('/')[0],
        ok: !failed,
        peers: peers.length,
      });
      for (const p of peers) {
        if (seen.has(p)) continue;
        seen.add(p);
        try {
          torrent.addPeer(p);
        } catch {}
      }
    }
  }
  return { at: Date.now(), total: seen.size, summary };
}

/** 磁力任务：连续几轮补节点，直到连上人 */
const injectedTorrents = new WeakSet();
function schedulePeerInjection(rec, torrent) {
  if (!torrent || injectedTorrents.has(torrent)) return;
  injectedTorrents.add(torrent);
  let round = 0;
  const tick = async () => {
    if (!torrent || torrent.destroyed || rec.doneAt) return;
    round += 1;
    try {
      const res = await injectPeers(torrent, (torrent.infoHash || rec.infoHash || '').toLowerCase());
      if (res) {
        rec.announce = res;
        console.log(`[peers] ${rec.name || rec.infoHash} 第${round}轮 注入 ${res.total} 个节点`);
      }
    } catch (err) {
      console.error('[peers] 注入失败', err?.message || err);
    }
    const thin = !torrent.ready || torrent.numPeers < 6;
    // 75 秒还拿不到元数据：自动重建一次 torrent（换一批 announce 重新握手），不打扰用户
    if (round === 5 && !torrent.ready && rec.magnet && !rec.autoRetried) {
      rec.autoRetried = true;
      try {
        const h = (rec.infoHash || torrent.infoHash || '').toLowerCase();
        if (torrent && !torrent.destroyed) {
          try {
            client.remove(h, { destroyStore: false });
          } catch {}
        }
        const fresh = addToClient(magnetWithTrackers(rec.magnet), { path: rec.path || config.downloadPath });
        rec.torrent = fresh;
        attachRecord(rec, fresh);
        console.log(`[auto-retry] ${rec.name || h} 自动重建握手`);
      } catch (err) {
        console.error('[auto-retry] 失败', err?.message || err);
      }
      return;
    }
    if (round < 12 && thin && !torrent.done) setTimeout(tick, 15000);
  };
  setTimeout(tick, 1200);
}

/** 预取视频文件尾部 1MB：MP4 的 moov 索引常放在文件末尾，先抓下来浏览器才能秒开（边下边播关键） */const tailPrefetched = new WeakSet();
function prefetchTail(torrent) {
  try {
    if (tailPrefetched.has(torrent)) return;
    const videos = torrent.files.filter((f) => MEDIA_EXT.has(extOf(f.name)) && f.length > 4 * 1024 * 1024);
    if (!videos.length) return;
    const f = videos.sort((a, b) => b.length - a.length)[0];
    tailPrefetched.add(torrent);
    const start = Math.max(0, f.length - 1024 * 1024);
    const rs = f.createReadStream({ start, end: f.length - 1 });
    rs.on('data', () => {});
    rs.on('error', () => {});
    rs.on('close', () => {});
  } catch {}
}

function attachRecord(rec, torrent) {
  rec.torrent = torrent;
  rec.error = null;
  const markMeta = () => {
    rec.name = torrent.name || rec.name;
    if (!rec.magnet && torrent.magnetURI) rec.magnet = torrent.magnetURI;
    rec.infoHash = torrent.infoHash;
    if (config.sequential) {
      try {
        torrent.files.forEach((f) => {
          if (MEDIA_EXT.has(extOf(f.name))) f.select();
        });
      } catch {}
    }
    // 用户只挑了部分文件：只下这些，其余取消下载
    if (Array.isArray(rec.files)) {
      try {
        torrent.files.forEach((f, i) => (rec.files.includes(i) ? f.select() : f.deselect()));
      } catch {}
    }
    prefetchTail(torrent);
    saveState();
  };
  if (torrent.ready) markMeta();
  torrent.on('ready', markMeta);
  torrent.on('metadata', markMeta);
  torrent.on('error', (err) => {
    rec.error = err?.message || String(err);
    console.error('[torrent error]', rec.error);
  });
  torrent.on('done', () => {
    rec.doneAt = Date.now();
    saveState();
  });
  schedulePeerInjection(rec, torrent);
  return torrent;
}

function startRecord(rec) {
  if (rec.torrent && !rec.torrent.destroyed) return rec.torrent;
  if (!rec.magnet) return null;
  const dup = client.torrents.find((t) => t.infoHash === rec.infoHash);
  if (dup) return attachRecord(rec, dup);
  try {
    const torrent = addToClient(magnetWithTrackers(rec.magnet), { path: rec.path || config.downloadPath });
    return attachRecord(rec, torrent);
  } catch (err) {
    rec.error = err?.message || String(err);
    return null;
  }
}

function stopRecord(rec, { removeFiles = false } = {}) {
  const t = rec.torrent;
  rec.torrent = null;
  if (!t) return Promise.resolve();
  return new Promise((resolve) => {
    try {
      const timer = setTimeout(resolve, 8000);
      t.destroy({ destroyStore: removeFiles }, () => {
        clearTimeout(timer);
        resolve();
      });
    } catch {
      resolve();
    }
  });
}

function findSubFor(files, file) {
  const base = path.basename(file.name, extOf(file.name)).toLowerCase();
  return files.find((f) => {
    if (!SUB_EXT.has(extOf(f.name))) return false;
    const subBase = path.basename(f.name, extOf(f.name)).toLowerCase();
    return subBase === base || subBase.startsWith(base) || base.startsWith(subBase);
  });
}

function serialize(rec) {
  const t = rec.torrent && !rec.torrent.destroyed ? rec.torrent : null;
  const ready = !!(t && t.ready);
  const files = ready
    ? t.files.map((f, i) => {
        const ext = extOf(f.name);
        return {
          index: i,
          name: path.basename(f.name),
          path: f.path,
          length: f.length,
          progress: f.progress || 0,
          kind: MEDIA_EXT.has(ext) ? 'video' : AUDIO_EXT.has(ext) ? 'audio' : IMG_EXT.has(ext) ? 'image' : SUB_EXT.has(ext) ? 'sub' : 'other',
          selected: Array.isArray(rec.files) ? rec.files.includes(i) : true,
        };
      })
    : [];
  const playable = files.filter((f) => f.kind === 'video' || f.kind === 'audio');
  let poster = null;
  if (ready) {
    const img = files.find((f) => f.kind === 'image' && /poster|cover|folder|fanart|thumb/i.test(f.name)) || files.find((f) => f.kind === 'image');
    if (img) poster = `/api/file/${rec.infoHash}/${img.index}`;
    else if (t.done) {
      const vid = files.find((f) => f.kind === 'video');
      if (vid) poster = `/api/thumb/${rec.infoHash}/${vid.index}`;
    }
  }
  const totalFiles = files.length;
  const trimmed = files
    .slice()
    .sort((a, b) => (a.kind === 'other') - (b.kind === 'other') || b.length - a.length)
    .slice(0, 300);

  const downloaded = t ? t.downloaded : 0;
  const length = t ? t.length : 0;
  return {
    infoHash: rec.infoHash,
    magnet: rec.magnet,
    name: rec.name || (t && t.name) || '解析中…',
    path: rec.path || config.downloadPath,
    addedAt: rec.addedAt || Date.now(),
    paused: !!rec.paused,
    error: rec.error || null,
    ready,
    progress: t ? t.progress || 0 : 0,
    downloaded,
    length,
    downloadSpeed: t ? t.downloadSpeed || 0 : 0,
    uploadSpeed: t ? t.uploadSpeed || 0 : 0,
    numPeers: t ? t.numPeers || 0 : 0,
    timeRemaining: t ? t.timeRemaining || 0 : 0,
    ratio: t ? t.ratio || 0 : 0,
    announce: rec.announce || null,
    done: !!(t && t.done),
    poster,
    totalFiles,
    files: trimmed,
    playable: playable.slice(0, 40).map((f) => ({
      ...f,
      sub: ready && f.kind === 'video' ? (() => {
        const s = findSubFor(files, t.files[f.index]);
        return s ? s.index : null;
      })() : null,
    })),
  };
}

/* ---------------- HTTP 服务 ---------------- */
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '2mb' }));

app.get('/api/config', (req, res) => {
  res.json({
    downloadPath: config.downloadPath,
    port: actualPort,
    defaultDownload: DEFAULT_DOWNLOAD,
    downloadLimitKB: config.downloadLimitKB,
    uploadLimitKB: config.uploadLimitKB,
    ffmpegPath: findFfmpeg() || '',
    extraTrackers: config.extraTrackers || '',
    trackers: trackerList(),
    sequential: config.sequential,
    version: APP_VERSION,
    platform: process.platform,
    node: process.version,
  });
});

/** 网络与引擎健康状态：DHT 节点数、连接数、端口 */
function buildStats() {
  let dhtNodes = 0;
  try {
    const nodes = client.dht ? client.dht.nodes : null;
    if (Array.isArray(nodes)) dhtNodes = nodes.length;
    else if (nodes && typeof nodes.size === 'number') dhtNodes = nodes.size;
    else if (nodes && typeof nodes === 'object') dhtNodes = Object.keys(nodes).length;
  } catch {
    dhtNodes = 0;
  }
  const torrents = [...records.values()].filter((r) => r.torrent && !r.torrent.destroyed);
  return {
    dhtNodes: Number.isFinite(dhtNodes) ? dhtNodes : 0,
    dhtPort: client.dhtPort || 0,
    torrentPort: client.torrentPort || 0,
    trackers: trackerList().length,
    peers: torrents.reduce((s, r) => s + (r.torrent.numPeers || 0), 0),
    downloadSpeed: client.downloadSpeed || 0,
    uploadSpeed: client.uploadSpeed || 0,
    active: torrents.length,
    total: records.size,
  };
}

app.get('/api/stats', (req, res) => {
  res.json(buildStats());
});

app.post('/api/config', async (req, res) => {
  const body = req.body || {};
  if (typeof body.downloadPath === 'string' && body.downloadPath.trim()) {
    const p = path.resolve(body.downloadPath.trim());
    try {
      fs.mkdirSync(p, { recursive: true });
      config.downloadPath = p;
    } catch (err) {
      return res.status(400).json({ error: '目录不可用：' + err.message });
    }
  }
  for (const k of ['downloadLimitKB', 'uploadLimitKB']) {
    if (Number.isFinite(Number(body[k])) && Number(body[k]) >= 0) config[k] = Number(body[k]);
  }
  if (typeof body.ffmpegPath === 'string') config.ffmpegPath = body.ffmpegPath.trim();
  if (typeof body.sequential === 'boolean') config.sequential = body.sequential;
  if (typeof body.extraTrackers === 'string') config.extraTrackers = body.extraTrackers.trim();
  writeJson(CONFIG_FILE, config);
  applyLimits();
  res.json({ ok: true, config });
});

app.get('/api/torrents', (req, res) => {
  const list = [...records.values()].map(serialize);
  list.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
  res.json({ torrents: list, stats: buildStats() });
});

/* ---------------- 磁力预览：先解析出文件清单，再挑文件与目录 ---------------- */
const PREVIEWS = new Map(); // infoHash -> { buf, json, at }

function kindOfName(name) {
  const ext = extOf(name);
  return MEDIA_EXT.has(ext) ? 'video' : AUDIO_EXT.has(ext) ? 'audio' : IMG_EXT.has(ext) ? 'image' : SUB_EXT.has(ext) ? 'sub' : 'other';
}

function previewPayload({ infoHash, name, magnet, files, source }) {
  const list = files.map((f, i) => {
    const p = String(f.path || f.name || '');
    const base = path.basename(p.replace(/\\/g, '/'));
    return {
      index: i,
      name: base,
      path: p.replace(/\\/g, '/'),
      length: f.length || 0,
      kind: kindOfName(p),
      selected: true,
    };
  });
  const totalLength = list.reduce((a, b) => a + b.length, 0);
  return { ok: true, infoHash, name: name || list[0]?.name || String(infoHash).slice(0, 8), magnet, source, totalLength, files: list };
}

function waitTorrentReady(torrent, timeoutMs = 22000) {
  if (torrent.ready) return Promise.resolve(true);
  return new Promise((resolve) => {
    let timer = null;
    const done = (v) => {
      clearTimeout(timer);
      torrent.removeListener('ready', onReady);
      torrent.removeListener('error', onErr);
      resolve(v);
    };
    const onReady = () => done(true);
    const onErr = () => done(false);
    timer = setTimeout(() => done(false), timeoutMs);
    torrent.once('ready', onReady);
    torrent.once('error', onErr);
  });
}

function ensureDir(p) {
  const dir = String(p || '').trim();
  if (!dir) return null;
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** P2P 路线：加临时种子 + 反复补节点，等元数据。返回 { promise, cancel } */
function p2pMetadata(magnet, hash, budgetMs = 46000) {
  let cancel = () => {};
  const promise = new Promise((resolve) => {
    let tmp = null;
    let pump = null;
    let guard = null;
    let finished = false;
    const done = (v) => {
      if (finished) return;
      finished = true;
      if (pump) clearInterval(pump);
      if (guard) clearTimeout(guard);
      if (tmp) {
        try {
          tmp.files.forEach((f) => f.deselect());
        } catch {}
        const th = tmp.infoHash;
        try {
          client.remove(th, { destroyStore: true });
        } catch {}
        console.log(`[p2p] 临时种子已清理 ${String(th).slice(0, 8)}`);
      }
      resolve(v);
    };
    cancel = () => done(null);
    try {
      tmp = addToClient(magnetWithTrackers(magnet), { path: config.downloadPath });
    } catch (e) {
      console.log('[p2p] 临时种子创建失败', e?.message || e);
      finished = true;
      return resolve(null);
    }
    const build = () => {
      if (!tmp || tmp.destroyed || !tmp.ready || !tmp.files?.length) return null;
      return {
        source: 'p2p',
        name: tmp.name || '',
        files: tmp.files.map((f) => ({ path: f.path, length: f.length })),
        buf: tmp.torrentFile || null,
      };
    };
    tmp.on('ready', () => {
      const payload = build();
      if (payload) done(payload);
    });
    tmp.on('error', () => {});
    pump = setInterval(() => {
      const payload = build();
      if (payload) return done(payload);
      if (tmp && !tmp.destroyed) injectPeers(tmp, hash).catch(() => {});
    }, 3500);
    injectPeers(tmp, hash)
      .then((r) => console.log(`[p2p] ${hash.slice(0, 8)} 首轮 tracker 注入 ${r?.total ?? 0} 个节点`))
      .catch((e) => console.log('[p2p] 注入失败', e?.message || e));
    tmp.on('wire', (w) => console.log(`[p2p] 连上节点 ${w.remoteAddress}:${w.remotePort} (${w.type})`));
    guard = setTimeout(() => done(null), budgetMs);
  });
  return { promise, cancel };
}

/** 解析磁力并把文件清单返回给界面（不下载，等用户确认） */
app.post('/api/preview', async (req, res) => {
  try {
    const magnet = magnetify(req.body?.magnet);
    const hash = infoHashFromMagnet(magnet);
    if (!hash) throw new Error('磁力链接不完整，缺少 info hash');

    const cachedPreview = PREVIEWS.get(hash);
    if (cachedPreview && Date.now() - cachedPreview.at < 10 * 60 * 1000) return res.json(cachedPreview.json);

    const rec = records.get(hash);
    if (rec && rec.torrent && !rec.torrent.destroyed && rec.torrent.ready) {
      return res.json(
        previewPayload({
          infoHash: hash,
          name: rec.torrent.name,
          magnet,
          source: 'task',
          files: rec.torrent.files.map((f) => ({ path: f.path, length: f.length })),
        }),
      );
    }

    let buf = null;
    let source = '';
    let files = [];
    let name = '';

    // ① 本地种子缓存：命中就 0 秒出清单
    const localBuf = readTorrentCache(hash);
    if (localBuf) {
      const parsed = filesFromTorrent(localBuf);
      if (parsed.files.length) {
        buf = localBuf;
        name = parsed.name;
        files = parsed.files;
        source = 'cache';
      }
    }

    // ② 没缓存：在线取种子 与 P2P 取元数据 同时开跑，谁先成功用谁
    if (!files.length) {
      const cacheTask = fetchMetadataCache(hash, 46000)
        .then((b) => {
          if (!b) return null;
          const parsed = filesFromTorrent(b);
          if (!parsed.files.length) return null;
          return { source: 'cache', name: parsed.name, files: parsed.files, buf: b };
        })
        .catch(() => null);
      const p2p = p2pMetadata(magnet, hash, 46000);
      const p2pTask = p2p.promise.catch(() => null);
      // 只认成功结果：某一路失败（返回 null）不结束等待，让另一路继续跑
      const onlySuccess = (p) =>
        new Promise((resolve) => {
          p.then((v) => {
            if (v && Array.isArray(v.files) && v.files.length) resolve(v);
          }).catch(() => {});
        });
      const winner = await Promise.race([
        onlySuccess(cacheTask),
        onlySuccess(p2pTask),
        new Promise((r) => setTimeout(() => r(null), 50000)),
      ]);
      // 在线缓存先成功时，把还在后台空等的 P2P 临时种子立刻撤掉，免得占了 infoHash 位置
      if (!winner || winner.source !== 'p2p') p2p.cancel();
      if (!winner || !winner.files.length) {
        throw new Error('没取到种子信息：这条磁力既没有公共缓存，也连不上任何节点。请确认链接完整，或过一会儿再试');
      }
      buf = winner.buf || null;
      name = winner.name || '';
      files = winner.files;
      source = winner.source;
      if (buf) writeTorrentCache(hash, buf);
    }

    const json = previewPayload({
      infoHash: hash,
      name,
      magnet,
      source,
      files,
    });
    PREVIEWS.set(hash, { buf, json, at: Date.now() });
    res.json(json);
  } catch (err) {
    res.status(400).json({ error: err?.message || '解析失败' });
  }
});

app.post('/api/torrents', async (req, res) => {
  try {
    const magnet = magnetify(req.body?.magnet);
    let infoHash = infoHashFromMagnet(magnet);
    const existing = infoHash && records.get(infoHash);
    if (existing) return res.json({ ok: true, duplicate: true, infoHash });

    let targetPath = config.downloadPath;
    const picked = ensureDir(req.body?.path);
    if (picked) targetPath = picked;

    const wanted = Array.isArray(req.body?.files) && req.body.files.length
      ? new Set(req.body.files.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0))
      : null;

    const preview = infoHash ? PREVIEWS.get(infoHash) : null;
    // 优先用预览阶段拿到的 / 本地缓存的种子：直接带完整元数据启动，跳过「等元数据」这一步
    let cachedBuf = preview?.buf || readTorrentCache(infoHash);
    let source = preview ? 'preview' : cachedBuf ? 'cache' : 'magnet';
    if (!cachedBuf && infoHash) {
      cachedBuf = await fetchMetadataCache(infoHash, Number(req.body?.cacheTimeout) || 2500);
      if (cachedBuf) source = 'cache';
    }

    // 预览阶段的临时种子可能还挂在客户端上：先摘掉，否则会报 duplicate torrent
    if (infoHash) {
      const dupLive = client.torrents.find((t) => t.infoHash === infoHash);
      if (dupLive) {
        try {
          client.remove(infoHash, { destroyStore: false });
        } catch {}
        await new Promise((r) => setTimeout(r, 300));
      }
    }

    const torrent = cachedBuf
      ? addToClient(cachedBuf, { path: targetPath, announce: trackerList() })
      : addToClient(magnetWithTrackers(magnet), { path: targetPath });
    infoHash = (torrent.infoHash || infoHash || '').toLowerCase();
    if (preview && infoHash) PREVIEWS.delete(infoHash);

    const rec = {
      infoHash,
      magnet: torrent.magnetURI || magnet,
      name: torrent.name || nameFromMagnet(magnet),
      addedAt: Date.now(),
      paused: false,
      path: targetPath,
      files: wanted ? [...wanted] : null,
    };
    records.set(infoHash, rec);
    attachRecord(rec, torrent);

    if (wanted) {
      const apply = () => {
        try {
          torrent.files.forEach((f, i) => (wanted.has(i) ? f.select() : f.deselect()));
        } catch {}
      };
      if (torrent.ready) apply();
      else torrent.once('ready', apply);
    }

    saveState();
    res.json({ ok: true, infoHash, source, path: targetPath });
  } catch (err) {
    res.status(400).json({ error: err?.message || '添加失败' });
  }
});

/** 诊断：逐个 HTTP Tracker 现场 announce，看看到底卡在哪一步 */app.get('/api/torrents/:hash/diag', async (req, res) => {  const hash = String(req.params.hash).toLowerCase();
  const rec = records.get(hash);
  if (!rec) return res.status(404).json({ error: '任务不存在' });
  const others = trackerList().filter((t) => /^https?:\/\//i.test(t));
  const results = await Promise.all(
    others.map(async (t) => {
      try {
        const peers = await announceHttp(hash, t, 7000);
        return { tracker: t, ok: true, peers: peers.length, sample: peers.slice(0, 3) };
      } catch (err) {
        return { tracker: t, ok: false, peers: 0, error: String(err?.message || err) };
      }
    }),
  );
  const t = rec.torrent && !rec.torrent.destroyed ? rec.torrent : null;
  res.json({
    infoHash: hash,
    magnet: rec.magnet,
    ready: !!(t && t.ready),
    numPeers: t ? t.numPeers : 0,
    downloadSpeed: t ? t.downloadSpeed : 0,
    totalFound: results.reduce((a, b) => a + (b.peers || 0), 0),
    okTrackers: results.filter((r) => r.ok).length,
    trackers: results,
  });
});

/** 元数据重试：把卡在「获取元数据」的任务重建一次（重新 announce 全部 Tracker） */
app.post('/api/torrents/:hash/retry', async (req, res) => {
  const hash = String(req.params.hash).toLowerCase();
  const rec = records.get(hash);
  if (!rec) return res.status(404).json({ error: '任务不存在' });
  try {
    const old = client.get(hash);
    // 已有元数据 / 已下完的任务绝不动它，避免误点重试把进度清掉
    if (rec.doneAt || (old && old.ready) || (old && old.progress >= 0.999)) {
      return res.json({ ok: true, already: true });
    }
    try {
      if (old) client.remove(hash, { destroyStore: false });
    } catch {}
    let buf = null;
    try {
      buf = await fetchMetadataCache(hash, 3000);
    } catch {}
    const torrent = buf
      ? addToClient(buf, { path: config.downloadPath, announce: trackerList() })
      : addToClient(magnetWithTrackers(rec.magnet), { path: config.downloadPath });
    rec.torrent = torrent;
    attachRecord(rec, torrent);
    res.json({ ok: true, source: buf ? 'cache' : 'magnet' });
  } catch (err) {
    res.status(400).json({ error: err?.message || '重试失败' });
  }
});

app.post('/api/torrents/file', express.raw({ type: '*/*', limit: '12mb' }), (req, res) => {
  try {
    const buf = req.body;
    if (!buf || !buf.length) return res.status(400).json({ error: '空文件' });
    const torrent = addToClient(buf, { path: config.downloadPath });
    const infoHash = (torrent.infoHash || '').toLowerCase();
    if (!infoHash) return res.status(400).json({ error: '种子文件解析失败' });
    if (records.has(infoHash)) return res.json({ ok: true, duplicate: true, infoHash });
    const rec = { infoHash, magnet: '', name: torrent.name || '种子任务', addedAt: Date.now(), paused: false };
    records.set(infoHash, rec);
    attachRecord(rec, torrent);
    setTimeout(() => {
      if (!rec.magnet && torrent.magnetURI) rec.magnet = torrent.magnetURI;
      saveState();
    }, 1500);
    res.json({ ok: true, infoHash });
  } catch (err) {
    res.status(400).json({ error: err?.message || '种子文件解析失败' });
  }
});

app.post('/api/torrents/:hash/pause', async (req, res) => {
  const rec = records.get(req.params.hash.toLowerCase());
  if (!rec) return res.status(404).json({ error: '任务不存在' });
  rec.paused = true;
  await stopRecord(rec, { removeFiles: false });
  saveState();
  res.json({ ok: true });
});

app.post('/api/torrents/:hash/resume', async (req, res) => {
  const rec = records.get(req.params.hash.toLowerCase());
  if (!rec) return res.status(404).json({ error: '任务不存在' });
  rec.paused = false;
  startRecord(rec);
  saveState();
  res.json({ ok: true });
});

app.delete('/api/torrents/:hash', async (req, res) => {
  const hash = req.params.hash.toLowerCase();
  const rec = records.get(hash);
  if (!rec) return res.status(404).json({ error: '任务不存在' });
  const removeFiles = req.query.files === '1';
  records.delete(hash);
  allowEmptyWrite = true;
  await stopRecord(rec, { removeFiles });
  if (removeFiles) {
    const dir = path.join(config.downloadPath, rec.name || '');
    try {
      if (rec.name && path.resolve(dir).startsWith(path.resolve(config.downloadPath))) {
        await fsp.rm(dir, { recursive: true, force: true });
      }
    } catch {}
  }
  saveState();
  res.json({ ok: true });
});

app.get('/api/torrents/:hash', (req, res) => {
  const rec = records.get(req.params.hash.toLowerCase());
  if (!rec) return res.status(404).json({ error: '任务不存在' });
  res.json(serialize(rec));
});

/* 边下边播：支持 Range 的视频/音频流 */
function handleFileStream(req, res, { downloadOnly = false } = {}) {
  const rec = records.get(String(req.params.hash).toLowerCase());
  const t = rec?.torrent;
  if (!rec || !t || t.destroyed) return res.status(404).json({ error: '任务不存在或已暂停' });
  if (!t.ready) return res.status(409).json({ error: '正在获取元数据，请稍候' });
  const idx = Number(req.params.idx);
  const file = t.files[idx];
  if (!file) return res.status(404).json({ error: '文件不存在' });

  const total = file.length;
  const ext = extOf(file.name);
  const type = MIME[ext] || 'application/octet-stream';
  const range = req.headers.range;
  const parseRange = (header) => {
    const m = /bytes=(\d*)-(\d*)/i.exec(header || '');
    if (!m) return null;
    let start = m[1] === '' ? null : Number(m[1]);
    let end = m[2] === '' ? null : Number(m[2]);
    if (start === null && end === null) return null;
    if (start === null) {
      start = Math.max(0, total - end);
      end = total - 1;
    }
    if (end === null || end >= total) end = total - 1;
    if (start > end || start >= total) return { invalid: true };
    return { start, end };
  };

  const r = range ? parseRange(range) : null;
  if (r && r.invalid) {
    res.writeHead(416, { 'Content-Range': `bytes */${total}` });
    return res.end();
  }
  const start = r ? r.start : 0;
  const end = r ? r.end : total - 1;

  const headers = {
    'Content-Type': type,
    'Accept-Ranges': 'bytes',
    'Content-Length': String(end - start + 1),
    'Cache-Control': 'no-store',
  };
  if (downloadOnly) headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(file.name))}`;
  res.writeHead(r ? 206 : 200, r ? { ...headers, 'Content-Range': `bytes ${start}-${end}/${total}` } : headers);

  if (req.method === 'HEAD') return res.end();

  let stream;
  try {
    stream = file.createReadStream({ start, end });
  } catch (err) {
    return res.end();
  }
  stream.on('error', () => {
    try { res.destroy(); } catch {}
  });
  res.on('close', () => {
    try { stream.destroy(); } catch {}
  });
  stream.pipe(res);
}

app.get('/api/stream/:hash/:idx', (req, res) => handleFileStream(req, res));
app.head('/api/stream/:hash/:idx', (req, res) => handleFileStream(req, res));
app.get('/api/download/:hash/:idx', (req, res) => handleFileStream(req, res, { downloadOnly: true }));
app.get('/api/file/:hash/:idx', (req, res) => handleFileStream(req, res));

/* 字幕：srt -> vtt */
function srtToVtt(text) {
  const clean = String(text).replace(/^\uFEFF/, '').replace(/\r+/g, '');
  const body = clean.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
  if (/^WEBVTT/.test(body)) return body;
  return 'WEBVTT\n\n' + body;
}

app.get('/api/subtitle/:hash/:idx', async (req, res) => {
  const rec = records.get(String(req.params.hash).toLowerCase());
  const t = rec?.torrent;
  if (!rec || !t || !t.ready) return res.status(404).end();
  const file = t.files[Number(req.params.idx)];
  if (!file) return res.status(404).end();
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of file.createReadStream({ start: 0, end: Math.min(file.length - 1, 3 * 1024 * 1024) })) {
      chunks.push(chunk);
      size += chunk.length;
      if (size > 3 * 1024 * 1024) break;
    }
    const text = Buffer.concat(chunks).toString('utf8');
    res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.end(srtToVtt(text));
  } catch {
    res.status(500).end();
  }
});

/* ---------------- 本地文件媒体库 ---------------- */
const LOCAL_FILE = path.join(DATA_DIR, 'local.json');
const localStore = readJson(LOCAL_FILE, { items: [] });
if (!Array.isArray(localStore.items)) localStore.items = [];
const saveLocal = () => writeJson(LOCAL_FILE, localStore);
const localIdOf = (p) => createHash('sha1').update(path.resolve(p).toLowerCase()).digest('hex').slice(0, 12);
const kindOfExt = (name) =>
  MEDIA_EXT.has(extOf(name)) ? 'video' : AUDIO_EXT.has(extOf(name)) ? 'audio' : 'other';

function localView(it) {
  let size = 0;
  let exists = false;
  try {
    const st = fs.statSync(it.path);
    size = st.size;
    exists = st.isFile();
  } catch {}
  return {
    id: it.id,
    path: it.path,
    name: path.basename(it.path),
    size,
    exists,
    kind: kindOfExt(it.path),
    addedAt: it.addedAt,
    thumb: exists ? `/api/local/thumb/${it.id}` : '',
  };
}

app.get('/api/local', (req, res) => {
  res.json({ items: localStore.items.map(localView) });
});

app.post('/api/local', (req, res) => {
  const body = req.body || {};
  const list = Array.isArray(body.paths) ? body.paths : body.path ? [body.path] : [];
  const added = [];
  for (const raw of list) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const abs = path.resolve(raw.trim());
    let st;
    try {
      st = fs.statSync(abs);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    if (kindOfExt(abs) === 'other') continue;
    const id = localIdOf(abs);
    if (localStore.items.some((x) => x.id === id)) continue;
    const item = { id, path: abs, addedAt: Date.now() };
    localStore.items.push(item);
    added.push(item);
  }
  saveLocal();
  res.json({ ok: true, added: added.map(localView) });
});

app.delete('/api/local/:id', (req, res) => {
  const id = String(req.params.id);
  const before = localStore.items.length;
  localStore.items = localStore.items.filter((x) => x.id !== id);
  saveLocal();
  res.json({ ok: true, removed: before - localStore.items.length });
});

function localItemOr404(req, res) {
  const it = localStore.items.find((x) => x.id === String(req.params.id));
  if (!it) {
    res.status(404).end();
    return null;
  }
  try {
    if (!fs.statSync(it.path).isFile()) throw new Error('missing');
  } catch {
    res.status(404).end();
    return null;
  }
  return it;
}

app.get('/api/local/stream/:id', (req, res) => {
  const it = localItemOr404(req, res);
  if (!it) return;
  const total = fs.statSync(it.path).size;
  const type = MIME[extOf(it.path)] || 'application/octet-stream';
  const m = /bytes=(\d*)-(\d*)/.exec(String(req.headers.range || ''));
  let start = 0;
  let end = total - 1;
  let partial = false;
  if (m && (m[1] || m[2])) {
    if (m[1] === '') {
      start = Math.max(0, total - Number(m[2]));
      end = total - 1;
    } else {
      start = Number(m[1]);
      if (m[2] !== '') end = Math.min(Number(m[2]), total - 1);
    }
    partial = true;
  }
  if (start >= total || start > end) {
    res.writeHead(416, { 'Content-Range': `bytes */${total}` });
    return res.end();
  }
  const headers = {
    'Content-Type': type,
    'Accept-Ranges': 'bytes',
    'Content-Length': String(end - start + 1),
    'Cache-Control': 'no-store',
  };
  res.writeHead(partial ? 206 : 200, partial ? { ...headers, 'Content-Range': `bytes ${start}-${end}/${total}` } : headers);
  if (req.method === 'HEAD') return res.end();
  const rs = fs.createReadStream(it.path, { start, end });
  rs.on('error', () => {
    try { res.destroy(); } catch {}
  });
  res.on('close', () => rs.destroy());
  rs.pipe(res);
});

const LOCAL_THUMB_DIR = path.join(DATA_DIR, 'thumbs-local');
fs.mkdirSync(LOCAL_THUMB_DIR, { recursive: true });

app.get('/api/local/thumb/:id', (req, res) => {
  const ff = findFfmpeg();
  if (!ff) return res.status(404).end();
  const it = localItemOr404(req, res);
  if (!it) return;
  const out = path.join(LOCAL_THUMB_DIR, `${it.id}.jpg`);
  if (fs.existsSync(out)) return res.sendFile(out);
  try {
    const proc = spawn(ff, ['-y', '-hide_banner', '-loglevel', 'error', '-ss', '3', '-i', it.path,
      '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '5', out], { stdio: 'ignore' });
    const reply = () => (fs.existsSync(out) ? res.sendFile(out) : res.status(404).end());
    proc.on('close', reply);
    proc.on('error', () => res.status(404).end());
  } catch {
    res.status(404).end();
  }
});

/* 视频封面缩略图：下载完成后用 ffmpeg 抽帧，结果缓存到 data/thumbs */
const THUMB_DIR = path.join(DATA_DIR, 'thumbs');
fs.mkdirSync(THUMB_DIR, { recursive: true });
const thumbPending = new Map();

app.get('/api/thumb/:hash/:idx', (req, res) => {
  const ff = findFfmpeg();
  if (!ff) return res.status(404).end();
  const rec = records.get(String(req.params.hash).toLowerCase());
  const t = rec?.torrent;
  if (!rec || !t || !t.ready) return res.status(404).end();
  const idx = Number(req.params.idx);
  const file = t.files[idx];
  if (!file) return res.status(404).end();

  const out = path.join(THUMB_DIR, `${rec.infoHash}-${idx}.jpg`);
  if (fs.existsSync(out)) return res.sendFile(out);

  const src = path.resolve(config.downloadPath, file.path);
  if (!src.startsWith(path.resolve(config.downloadPath)) || !fs.existsSync(src)) return res.status(404).end();

  const key = out;
  if (thumbPending.has(key)) {
    thumbPending.get(key).push(res);
    return;
  }
  thumbPending.set(key, [res]);
  const done = (ok) => {
    const waiting = thumbPending.get(key) || [];
    thumbPending.delete(key);
    for (const r of waiting) {
      if (ok && fs.existsSync(out)) r.sendFile(out);
      else r.status(404).end();
    }
  };
  try {
    const proc = spawn(ff, ['-y', '-hide_banner', '-loglevel', 'error', '-ss', '5', '-i', src,
      '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '5', out], { stdio: 'ignore' });
    proc.on('close', (code) => done(code === 0));
    proc.on('error', () => done(false));
  } catch {
    done(false);
  }
});

/* 兼容转码（浏览器不支持的封装/音轨时使用） */
let ffmpegChecked = false;
let ffmpegCache = '';
function findFfmpeg() {
  if (config.ffmpegPath && fs.existsSync(config.ffmpegPath)) return config.ffmpegPath;
  if (ffmpegChecked) return ffmpegCache;
  ffmpegChecked = true;
  const bin = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const candidates = [
    path.join(__dirname, 'runtime', bin), // 随包内置，免安装
    path.join(__dirname, 'bin', bin),
    path.join(__dirname, 'ffmpeg', 'bin', bin),
    'C:\\ffmpeg\\bin\\ffmpeg.exe',
  ];
  for (const c of candidates) if (fs.existsSync(c)) return (ffmpegCache = c);
  const dirs = String(process.env.PATH || '').split(path.delimiter);
  for (const d of dirs) {
    const f = path.join(d, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
    if (fs.existsSync(f)) return (ffmpegCache = f);
  }
  return (ffmpegCache = '');
}

app.get('/api/transcode/:hash/:idx', (req, res) => {
  const ff = findFfmpeg();
  if (!ff) return res.status(501).json({ error: '未检测到 ffmpeg，无法转码播放' });
  const rec = records.get(String(req.params.hash).toLowerCase());
  const t = rec?.torrent;
  if (!rec || !t || !t.ready) return res.status(404).json({ error: '任务未就绪' });
  const file = t.files[Number(req.params.idx)];
  if (!file) return res.status(404).json({ error: '文件不存在' });

  res.writeHead(200, { 'Content-Type': 'video/mp4', 'Cache-Control': 'no-store' });
  const args = [
    '-hide_banner', '-loglevel', 'error',
    '-i', 'pipe:0',
    '-c:v', 'copy',
    '-c:a', 'aac', '-b:a', '192k', '-ac', '2',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
    '-f', 'mp4', 'pipe:1',
  ];
  const proc = spawn(ff, args, { stdio: ['pipe', 'pipe', 'ignore'] });
  let stream;
  try {
    stream = file.createReadStream();
  } catch {
    try { proc.kill(); } catch {}
    return res.end();
  }
  stream.pipe(proc.stdin);
  proc.stdout.pipe(res);
  const kill = () => {
    try { stream.destroy(); } catch {}
    try { proc.kill(); } catch {}
  };
  res.on('close', kill);
  proc.on('error', () => {
    kill();
    try { res.end(); } catch {}
  });
});

/* 开发者自测用：把本机文件做成种子（仅在 RUNGE_DEV=1 时可用） */
app.post('/api/dev/seed', (req, res) => {
  if (process.env.RUNGE_DEV !== '1') return res.status(404).json({ error: 'not found' });
  const file = path.resolve(String(req.body?.path || ''));
  if (!fs.existsSync(file)) return res.status(400).json({ error: '文件不存在' });
  client.seed(file, { path: config.downloadPath }, (torrent) => {
    const infoHash = torrent.infoHash.toLowerCase();
    if (!records.has(infoHash)) {
      const rec = {
        infoHash,
        magnet: torrent.magnetURI,
        name: torrent.name,
        addedAt: Date.now(),
        paused: false,
        ephemeral: true,
      };
      records.set(infoHash, rec);
      attachRecord(rec, torrent);
    }
    res.json({ ok: true, infoHash, magnet: torrent.magnetURI });
  });
});

app.post('/api/reveal', async (req, res) => {
  const rec = records.get(String(req.body?.hash || '').toLowerCase());
  const target = rec?.name ? path.join(config.downloadPath, rec.name) : config.downloadPath;
  try {
    if (process.platform === 'win32') spawn('explorer.exe', [fs.existsSync(target) ? target : config.downloadPath], { detached: true, stdio: 'ignore' }).unref();
    else if (process.platform === 'darwin') spawn('open', [fs.existsSync(target) ? target : config.downloadPath], { detached: true, stdio: 'ignore' }).unref();
    else spawn('xdg-open', [fs.existsSync(target) ? target : config.downloadPath], { detached: true, stdio: 'ignore' }).unref();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* 供外部（桌面端）优雅关闭：保存状态后退出 */
app.post('/api/shutdown', (req, res) => {
  res.json({ ok: true });
  setTimeout(() => {
    shutdown();
    setTimeout(() => process.exit(0), 300);
  }, 120);
});

// 静态资源禁用缓存：界面升级后立刻生效，避免旧 JS/CSS 被浏览器缓存住
app.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'], etag: false, lastModified: false }));

app.use((req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'not found' });
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

/* ---------------- 限速 ---------------- */
function applyLimits() {
  try {
    client.throttleDownload = config.downloadLimitKB > 0 ? config.downloadLimitKB * 1024 : -1;
    client.throttleUpload = config.uploadLimitKB > 0 ? config.uploadLimitKB * 1024 : -1;
  } catch {}
}

/* ---------------- 启动 ---------------- */
let actualPort = config.port;

function startServer(port, attempt = 0) {
  const server = app.listen(port, '127.0.0.1');
  server.on('listening', () => {
    actualPort = port;
    applyLimits();
    console.log('');
    console.log('  ██  Runge Torrent 已启动');
    console.log(`  ██  界面地址: http://127.0.0.1:${port}`);
    console.log(`  ██  下载目录: ${config.downloadPath}`);
    console.log('');
    restore();
  });
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE' && attempt < 8) {
      startServer(port + 1, attempt + 1);
    } else {
      console.error('[服务启动失败]', err.message);
      process.exit(1);
    }
  });
  return server;
}

function restore() {
  let delay = 0;
  for (const item of state.torrents) {
    if (!item || !item.infoHash) continue;
    const rec = {
      infoHash: String(item.infoHash).toLowerCase(),
      magnet: item.magnet || '',
      name: item.name || '',
      addedAt: item.addedAt || Date.now(),
      paused: !!item.paused,
      path: item.path || '',
    };
    records.set(rec.infoHash, rec);
    if (!rec.paused && rec.magnet) {
      setTimeout(() => {
        try {
          startRecord(rec);
        } catch {}
      }, (delay += 250));
    }
  }
  if (records.size) console.log(`  ██  已恢复 ${records.size} 个任务`);
}

/** 供桌面端/CLI 调用：启动本地服务，返回实际端口 */
export function startService(port = Number(process.env.RUNGE_PORT) || Number(config.port) || 7777, attempt = 0) {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, '127.0.0.1');
    server.once('listening', () => {
      actualPort = port;
      applyLimits();
      restore();
      resolve({ port, url: `http://127.0.0.1:${port}`, server });
    });
    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE' && attempt < 8) {
        resolve(startService(port + 1, attempt + 1));
      } else {
        reject(err);
      }
    });
  });
}

export function shutdown() {
  try {
    writeJson(STATE_FILE, {
      torrents: [...records.values()].filter((r) => !r.ephemeral).map((r) => ({
        infoHash: r.infoHash, magnet: r.magnet, name: r.name, addedAt: r.addedAt, paused: r.paused,
      })),
    });
  } catch {}
  try {
    client.destroy();
  } catch {}
}

/* 直接用 node server.js 运行时才自动启动（Electron 里由主进程调用 startService） */
const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  startService()
    .then(({ port }) => {
      console.log('');
      console.log('  ██  Runge Torrent 已启动');
      console.log(`  ██  界面地址: http://127.0.0.1:${port}`);
      console.log(`  ██  下载目录: ${config.downloadPath}`);
      console.log('');
    })
    .catch((err) => {
      console.error('[服务启动失败]', err.message);
      process.exit(1);
    });

  process.on('SIGINT', () => {
    console.log('\n正在保存状态并退出…');
    shutdown();
    setTimeout(() => process.exit(0), 800);
  });
}
