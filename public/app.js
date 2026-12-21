/* ============ Runge Torrent 前端 ============ */
document.documentElement.dataset.build = '1.2.21';
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const state = {
  torrents: [],
  filter: 'all',
  view: 'transfers',
  drawerHash: null,
  config: null,
  stats: null,
  local: [],
  player: { hash: null, idx: null, localId: null, sub: null, fallback: false, hideTimer: null },
};

/* ---------------- 工具函数 ---------------- */
const fmtBytes = (n) => {
  n = Number(n) || 0;
  if (n < 1024) return n + ' B';
  const u = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return (n >= 100 ? n.toFixed(0) : n.toFixed(n >= 10 ? 1 : 2)) + ' ' + u[i];
};
const fmtSpeed = (n) => fmtBytes(n) + '/s';
const fmtTime = (s) => {
  s = Math.max(0, Math.round(Number(s) || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  const p = (x) => String(x).padStart(2, '0');
  return h > 0 ? `${h}:${p(m)}:${p(ss)}` : `${p(m)}:${p(ss)}`;
};
const fmtDur = (s) => {
  if (!Number.isFinite(s) || s <= 0) return '—';
  if (s < 3600) return Math.round(s / 60) + ' 分钟';
  const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60);
  return `${h} 小时${m ? ' ' + m + ' 分' : ''}`;
};
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function toast(msg, type = '') {
  const el = document.createElement('div');
  el.className = 'toast ' + type;
  el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity .25s ease, transform .25s ease';
    el.style.opacity = '0';
    el.style.transform = 'translateY(8px)';
    setTimeout(() => el.remove(), 260);
  }, 2600);
}

async function api(path, opts = {}) {
  const res = await fetch(path, opts);
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? await res.json() : await res.text();
  if (!res.ok) throw new Error((data && data.error) || `请求失败 (${res.status})`);
  return data;
}

function confirmDialog(title, desc, okText = '确认') {
  return new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.className = 'confirm';
    wrap.innerHTML = `
      <div class="confirm-card">
        <h3>${esc(title)}</h3>
        <p>${esc(desc)}</p>
        <div class="confirm-actions">
          <button class="ghost-btn" data-act="no">取消</button>
          <button class="btn-danger" data-act="yes">${esc(okText)}</button>
        </div>
      </div>`;
    document.body.appendChild(wrap);
    wrap.addEventListener('click', (e) => {
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (act) { wrap.remove(); resolve(act === 'yes'); }
      else if (e.target === wrap) { wrap.remove(); resolve(false); }
    });
  });
}

/* ---------------- 状态轮询 ---------------- */
let pollTimer = null;
async function refresh() {
  try {
    const [data, localData] = await Promise.all([api('/api/torrents'), api('/api/local')]);
    state.torrents = data.torrents || [];
    if (data.stats) state.stats = data.stats;
    state.local = localData.items || [];
    renderAll();
  } catch (err) {
    // 静默重试
  }
}
function startPolling() {
  clearInterval(pollTimer);
  pollTimer = setInterval(refresh, 1200);
}

/* ---------------- 渲染：任务列表 ---------------- */
const badgeOf = (t) => {
  if (t.error) return { cls: 'err', text: '异常' };
  if (t.paused) return { cls: 'paused', text: '已暂停' };
  if (t.done) return { cls: 'live', text: '已完成' };
  if (!t.ready) return { cls: '', text: '获取元数据' };
  if (t.progress >= 0.999) return { cls: 'live', text: '校验中' };
  if (t.downloadSpeed > 0) return { cls: 'live', text: '下载中' };
  if (!t.numPeers) return { cls: 'err', text: '暂无做种者' };
  return { cls: '', text: '等待节点' };
};

function iconFor(kind) {
  if (kind === 'video') return '<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
  if (kind === 'audio') return '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M9 18V6l10-2v12"/><circle cx="7" cy="18" r="2.4"/><circle cx="17" cy="16" r="2.4"/></svg>';
  return '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M4 7h16M4 12h10M4 17h7"/></svg>';
}

function taskKind(t) {
  if (t.playable && t.playable.length) return t.playable[0].kind;
  return 'other';
}

function taskSig(t) {
  return [t.infoHash, t.paused, t.done, t.error || '', t.ready, t.playable.length, t.totalFiles, t.poster || ''].join('|');
}

function taskCard(t) {
  const b = badgeOf(t);
  const pct = Math.min(100, Math.round((t.progress || 0) * 1000) / 10);
  const kind = taskKind(t);
  const poster = t.poster
    ? `${iconFor(kind)}<img src="${esc(t.poster)}" alt="" onerror="this.remove()"/>`
    : iconFor(kind);
  const playBtn = t.playable && t.playable.length
    ? `<button class="play-fab" data-act="play">${t.progress >= 0.999 ? '播放' : '边下边播'}</button>`
    : '';
  return `
    <div class="task ${t.done ? 'is-done' : ''} ${t.paused ? 'is-paused' : ''}" data-hash="${t.infoHash}">
      <div class="task-thumb">${poster}</div>
      <div class="task-main">
        <div class="task-title-row">
          <span class="task-title" data-act="detail" title="${esc(t.name)}">${esc(t.name)}</span>
          <span class="badge ${b.cls}" data-role="badge">${b.text}</span>
        </div>
        <div class="bar-row">
          <div class="bar"><div class="bar-fill" data-role="fill"></div></div>
          <span class="bar-pct" data-role="pct">${pct.toFixed(1)}%</span>
        </div>
        <div class="task-meta" data-role="meta"></div>
      </div>
      <div class="task-actions">
        ${playBtn}
        <button class="icon-btn" data-act="toggle" title="暂停/继续">
          ${t.paused
            ? '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>'
            : '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><rect x="7" y="5" width="3.6" height="14" rx="1.2"/><rect x="13.4" y="5" width="3.6" height="14" rx="1.2"/></svg>'}
        </button>
        <button class="icon-btn" data-act="detail" title="文件列表">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 7h16M4 12h16M4 17h10"/></svg>
        </button>
        <button class="icon-btn" data-act="delete" title="移除任务">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 7h14M10 7V5h4v2M6.5 7l.8 12h9.4l.8-12"/></svg>
        </button>
      </div>
    </div>`;
}

function metaHtml(t) {
  const parts = [];
  if (t.length) parts.push(`<span>大小 <em>${fmtBytes(t.length)}</em></span>`);
  parts.push(`<span>已下载 <em>${fmtBytes(t.downloaded)}</em></span>`);
  if (!t.paused && t.downloadSpeed > 0) parts.push(`<span class="speed-down">↓ ${fmtSpeed(t.downloadSpeed)}</span>`);
  if (!t.paused && t.uploadSpeed > 0) parts.push(`<span class="speed-up">↑ ${fmtSpeed(t.uploadSpeed)}</span>`);
  parts.push(`<span>节点 <em>${t.numPeers}</em></span>`);
  if (!t.done && t.timeRemaining > 0 && t.timeRemaining < 86400000 * 7) parts.push(`<span>剩余 <em>${fmtDur(t.timeRemaining / 1000)}</em></span>`);
  if (t.error) parts.push(`<span style="color:#FFB3C4">${esc(t.error).slice(0, 80)}</span>`);
  if (!t.ready && !t.paused && Date.now() - (t.addedAt || 0) > 8000) {
    parts.push(
      t.numPeers
        ? '<span style="color:#FFC46B">已连上节点，正在拉取种子信息…</span>'
        : '<span style="color:#FFC46B">还没连上节点 <button class="retry-btn" data-act="retry">重新解析</button><button class="retry-btn" data-act="diag">诊断</button></span>',
    );
  }
  if (!t.ready && !t.paused && !t.numPeers && Date.now() - (t.addedAt || 0) > 45000) {
    parts.push('<span style="color:#FFC46B">长时间 0 节点：可能无人做种 → 到「设置 → Tracker 补充」里加几条，或换个磁力</span>');
  }
  return parts.join('');
}

function updateTaskNode(node, t) {
  const pct = Math.min(100, Math.round((t.progress || 0) * 1000) / 10);
  const fill = $('[data-role="fill"]', node);
  if (fill) fill.style.width = pct + '%';
  const pctEl = $('[data-role="pct"]', node);
  if (pctEl) pctEl.textContent = pct.toFixed(1) + '%';
  const meta = $('[data-role="meta"]', node);
  if (meta) meta.innerHTML = metaHtml(t);
  node.classList.toggle('is-done', !!t.done);
  node.classList.toggle('is-paused', !!t.paused);
}

function renderTasks() {
  const list = $('#taskList');
  let items = state.torrents.slice();
  if (state.filter === 'active') items = items.filter((t) => !t.done);
  if (state.filter === 'done') items = items.filter((t) => t.done);

  const sig = items.map((t) => t.infoHash + ':' + taskSig(t)).join(',');
  if (list.dataset.sig !== sig) {
    list.dataset.sig = sig;
    list.innerHTML = items.map(taskCard).join('');
  }
  for (const t of items) {
    const node = list.querySelector(`[data-hash="${t.infoHash}"]`);
    if (node) updateTaskNode(node, t);
  }
  $('#emptyState').hidden = state.torrents.length > 0;
  $('#navCount').textContent = state.torrents.length;
  $('#railTasks').textContent = `${state.torrents.length} 个任务`;
}

/* ---------------- 渲染：统计 ---------------- */
function renderStats() {
  let down = 0, up = 0, peers = 0, done = 0, total = 0;
  for (const t of state.torrents) {
    if (!t.paused) { down += t.downloadSpeed || 0; up += t.uploadSpeed || 0; }
    peers += t.numPeers || 0;
    if (t.done) done++;
    total += t.downloaded || 0;
  }
  $('#statDown').textContent = fmtSpeed(down);
  $('#statUp').textContent = fmtSpeed(up);
  $('#statPeers').textContent = peers;
  $('#statDone').textContent = done;

  $('#railDown').textContent = fmtSpeed(down);
  $('#railUp').textContent = '↑ ' + fmtSpeed(up);
  const pct = Math.min(1, total / (50 * 1024 ** 3));
  $('#orbArc').style.strokeDashoffset = String(188.5 * (1 - pct));
}

/* ---------------- 渲染：媒体库 ---------------- */
function localCardHtml(it) {
  const thumb = it.kind === 'video' && it.thumb ? `<img src="${it.thumb}" alt="" onerror="this.remove()"/>` : '';
  return `
    <div class="lib-card is-local" data-local="${it.id}">
      <div class="lib-poster">
        ${thumb}
        ${iconFor(it.kind)}
        <span class="lib-badge">本地</span>
        <div class="lib-play"><span>
          <svg viewBox="0 0 24 24" width="18" height="18" fill="#fff"><path d="M8 5v14l11-7z"/></svg>
        </span></div>
      </div>
      <div class="lib-info">
        <div class="lib-name">${esc(it.name)}</div>
        <div class="lib-sub">${fmtBytes(it.size)} · ${it.kind === 'audio' ? '音频' : '视频'}${it.exists ? '' : ' · 文件不存在'}</div>
      </div>
      <button class="lib-del" data-del-local="${it.id}" title="从媒体库移除">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>
      </button>
    </div>`;
}

function renderLibrary() {
  const grid = $('#libraryGrid');
  const locals = state.local || [];
  const cards = [];
  for (const t of state.torrents) {
    for (const f of t.playable || []) {
      if ((f.progress || 0) < 0.999 && !t.done) continue;
      cards.push({ t, f });
    }
  }
  const empty = locals.length === 0 && cards.length === 0;
  grid.classList.toggle('is-empty', empty);

  const sig = locals.map((x) => x.id + (x.exists ? '1' : '0')).join(',') + '|' +
    cards.map((c) => c.t.infoHash + '/' + c.f.index).join(',');
  if (grid.dataset.sig === sig) return;
  grid.dataset.sig = sig;

  /* 只替换卡片，保留下载框（虚拟框）在首位 */
  grid.querySelectorAll('.lib-card').forEach((el) => el.remove());
  const addTile = $('#addLocalBtn');
  if (addTile && addTile.parentElement !== grid) grid.prepend(addTile);
  grid.insertAdjacentHTML('beforeend', locals.map(localCardHtml).join('') + cards.map(({ t, f }) => {
    const thumb = f.kind === 'video' ? `/api/thumb/${t.infoHash}/${f.index}` : '';
    return `
    <div class="lib-card" data-hash="${t.infoHash}" data-idx="${f.index}">
      <div class="lib-poster">
        ${thumb ? `<img src="${thumb}" alt="" onerror="this.remove()"/>` : ''}
        ${iconFor(f.kind)}
        <div class="lib-play"><span>
          <svg viewBox="0 0 24 24" width="18" height="18" fill="#fff"><path d="M8 5v14l11-7z"/></svg>
        </span></div>
      </div>
      <div class="lib-info">
        <div class="lib-name">${esc(f.name)}</div>
        <div class="lib-sub">${fmtBytes(f.length)} · ${f.kind === 'audio' ? '音频' : '视频'}</div>
      </div>
    </div>`;
  }).join(''));
}

function renderAll() {
  renderStats();
  renderTasks();
  renderLibrary();
  if (state.drawerHash) renderDrawer(state.drawerHash);
}

/* ---------------- 任务操作 ---------------- */
async function addMagnet(text) {
  const value = (text ?? $('#magnetInput').value).trim();
  if (!value) return toast('请先粘贴磁力链接', 'err');
  try {
    const res = await api('/api/torrents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ magnet: value }),
    });
    $('#magnetInput').value = '';
    toast(res.duplicate ? '该任务已在列表中' : '已添加任务，正在连接节点…', res.duplicate ? '' : 'ok');
    refresh();
  } catch (err) {
    toast(err.message, 'err');
  }
}

async function uploadTorrent(file) {
  if (!file) return;
  try {
    const buf = await file.arrayBuffer();
    await api('/api/torrents/file', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: buf,
    });
    toast('种子已添加', 'ok');
    refresh();
  } catch (err) {
    toast(err.message, 'err');
  }
}

async function retryTask(hash) {
  toast('正在重新解析种子信息…');
  try {
    const res = await api(`/api/torrents/${hash}/retry`, { method: 'POST' });
    toast(res.source === 'cache' ? '已从缓存取到种子信息' : '已重新连接 Tracker，正在拉取…', 'ok');
    refresh();
  } catch (err) {
    toast(err.message, 'err');
  }
}

async function diagTask(hash) {
  toast('正在测试各 Tracker 连通性…');
  try {
    const d = await api(`/api/torrents/${hash}/diag`);
    const ok = d.okTrackers || 0;
    const found = d.totalFound || 0;
    if (!ok) return toast('所有 HTTP Tracker 都连不上：网络被拦，或磁力已失效', 'err');
    if (!found) return toast(`连上 ${ok} 个 Tracker，但没有任何节点：这条磁力基本没人做种了`, 'err');
    toast(`连上 ${ok} 个 Tracker，找到 ${found} 个节点，正在连接…`, 'ok');
    setTimeout(() => retryTask(hash), 500);
  } catch (err) {
    toast(err.message, 'err');
  }
}

/* ---------------- 磁力预览：挑文件 + 挑存放目录 ---------------- */
let previewEl = null;
function closeMagnetPreview() {
  if (previewEl) {
    previewEl.remove();
    previewEl = null;
  }
}

async function openMagnetPreview(magnet) {
  if (!magnet) return;
  const hm = /urn:btih:([0-9a-zA-Z]{32,40})/i.exec(magnet);
  const hash = hm ? hm[1].toLowerCase() : '';
  if (hash && state.torrents.some((t) => t.infoHash === hash)) {
    toast('这条任务已经在列表里了');
    return;
  }
  closeMagnetPreview();

  let cfg = state.config;
  if (!cfg) {
    try {
      cfg = await api('/api/config');
      state.config = cfg;
    } catch {}
  }
  const remembered = (() => {
    try {
      return localStorage.getItem('rt:lastPath') || '';
    } catch {
      return '';
    }
  })();
  const dir = remembered || (cfg && cfg.downloadPath) || '';

  const wrap = document.createElement('div');
  wrap.className = 'confirm magnet-modal';
  wrap.innerHTML = `
    <div class="confirm-card magnet-card">
      <div class="mm-head">
        <h3>已识别磁力链接</h3>
        <button class="icon-btn" data-act="close" title="关闭">✕</button>
      </div>
      <div class="mm-body" data-role="body">
        <div class="mm-loading"><span class="mm-spin"></span>正在解析种子内容…（首次需要联网取种子，最长约 40 秒）</div>
      </div>
      <div class="mm-foot">
        <div class="mm-path">
          <span class="mm-path-label">保存到</span>
          <input class="mm-path-input" data-role="path" value="${esc(dir)}" spellcheck="false" />
          <button class="ghost-btn" data-act="pick">选择文件夹</button>
        </div>
        <div class="mm-actions">
          <button class="ghost-btn" data-act="toselect">全选</button>
          <button class="ghost-btn" data-act="tomedial">只选视频音频</button>
          <button class="primary-btn" data-act="start" disabled>开始下载</button>
        </div>
      </div>
    </div>`;
  document.body.appendChild(wrap);
  previewEl = wrap;

  let fileList = [];
  let previewName = '';
  let previewTotal = 0;
  const selected = new Set();
  const bodyEl = $('[data-role="body"]', wrap);
  const startBtn = $('[data-act="start"]', wrap);
  const pathInput = $('[data-role="path"]', wrap);

  const syncStart = () => {
    startBtn.disabled = !fileList.length || !selected.size;
    startBtn.textContent = selected.size ? `开始下载（${selected.size}）` : '开始下载';
  };

  const renderFiles = () => {
    if (!fileList.length) {
      bodyEl.innerHTML = '<div class="mm-empty">这个种子里没有可选文件</div>';
      return;
    }
    const kindText = { video: '视频', audio: '音频', image: '图片', sub: '字幕', other: '其他' };
    bodyEl.innerHTML = `
      <div class="mm-name">${esc(previewName)}</div>
      <div class="mm-size">共 ${fileList.length} 个文件 · ${fmtBytes(previewTotal)}</div>
      <ul class="mm-list">
        ${fileList
          .map(
            (f) => `<li class="mm-item ${selected.has(f.index) ? 'on' : ''}" data-idx="${f.index}">
              <label>
                <input type="checkbox" ${selected.has(f.index) ? 'checked' : ''} data-role="cb" />
                <span class="mm-kind ${f.kind}">${kindText[f.kind] || '其他'}</span>
                <span class="mm-fname" title="${esc(f.path)}">${esc(f.name)}</span>
                <span class="mm-fsize">${fmtBytes(f.length)}</span>
              </label>
            </li>`,
          )
          .join('')}
      </ul>`;
    bodyEl.querySelectorAll('[data-role="cb"]').forEach((cb) => {
      cb.addEventListener('change', () => {
        const li = cb.closest('.mm-item');
        const idx = Number(li.dataset.idx);
        if (cb.checked) selected.add(idx);
        else selected.delete(idx);
        li.classList.toggle('on', cb.checked);
        syncStart();
      });
    });
  };

  wrap.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!act) {
      if (e.target === wrap) closeMagnetPreview();
      return;
    }
    if (act === 'close') return closeMagnetPreview();
    if (act === 'toselect') {
      fileList.forEach((f) => selected.add(f.index));
      renderFiles();
      syncStart();
      return;
    }
    if (act === 'tomedial') {
      selected.clear();
      fileList.forEach((f) => {
        if (f.kind === 'video' || f.kind === 'audio') selected.add(f.index);
      });
      renderFiles();
      syncStart();
      return;
    }
    if (act === 'pick') {
      if (window.desktop?.pickFolder) {
        const picked = await window.desktop.pickFolder();
        if (picked) pathInput.value = picked;
      } else toast('浏览器版无法选择文件夹', 'err');
      return;
    }
    if (act === 'start') {
      if (startBtn.dataset.fallback === '1') {
        closeMagnetPreview();
        return addMagnet(magnet);
      }
      const path = pathInput.value.trim();
      startBtn.disabled = true;
      startBtn.textContent = '正在添加…';
      try {
        await api('/api/torrents', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ magnet, path, files: [...selected] }),
        });
        toast('已添加任务，开始下载', 'ok');
        try {
          if (path) localStorage.setItem('rt:lastPath', path);
        } catch {}
        closeMagnetPreview();
        refresh();
      } catch (err) {
        toast(err.message, 'err');
        syncStart();
      }
    }
  });

  try {
    const pv = await api('/api/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ magnet }),
    });
    if (!previewEl) return;
    previewName = pv.name || '';
    previewTotal = pv.totalLength || 0;
    fileList = pv.files || [];
    selected.clear();
    fileList.forEach((f) => {
      if (f.kind === 'video' || f.kind === 'audio') selected.add(f.index);
    });
    if (!selected.size) fileList.forEach((f) => selected.add(f.index));
    renderFiles();
    syncStart();
  } catch (err) {
    if (!previewEl) return;
    bodyEl.innerHTML = `<div class="mm-error">${esc(err.message)}<div class="mm-error-tip">可以直接把这条磁力加进列表让它慢慢找节点，或改用种子文件添加。</div></div>`;
    startBtn.textContent = '直接添加任务';
    startBtn.disabled = false;
    startBtn.dataset.fallback = '1';
  }
}

async function toggleTask(hash) {
  const t = state.torrents.find((x) => x.infoHash === hash);
  if (!t) return;
  try {
    await api(`/api/torrents/${hash}/${t.paused ? 'resume' : 'pause'}`, { method: 'POST' });
    refresh();
  } catch (err) {
    toast(err.message, 'err');
  }
}

async function deleteTask(hash) {
  const t = state.torrents.find((x) => x.infoHash === hash);
  if (!t) return;
  const ok = await confirmDialog('移除任务', `确认移除「${t.name}」？已下载的文件会保留在下载目录中。`, '移除');
  if (!ok) return;
  try {
    await api(`/api/torrents/${hash}`, { method: 'DELETE' });
    if (state.drawerHash === hash) closeDrawer();
    toast('任务已移除');
    refresh();
  } catch (err) {
    toast(err.message, 'err');
  }
}

/* ---------------- 抽屉 ---------------- */
function openDrawer(hash) {
  state.drawerHash = hash;
  $('#drawer').hidden = false;
  $('#drawerMask').hidden = false;
  renderDrawer(hash);
}
function closeDrawer() {
  state.drawerHash = null;
  $('#drawer').hidden = true;
  $('#drawerMask').hidden = true;
}
function renderDrawer(hash) {
  const t = state.torrents.find((x) => x.infoHash === hash);
  if (!t) { closeDrawer(); return; }
  $('#drawerTitle').textContent = t.name;
  $('#drawerSub').textContent = `节点 ${t.numPeers} · ${fmtBytes(t.downloaded)} / ${fmtBytes(t.length)} · ${((t.progress || 0) * 100).toFixed(1)}%`;

  const rows = (t.files || []).map((f) => {
    const kindCls = f.kind === 'video' ? '' : f.kind;
    const label = { video: '视频', audio: '音频', sub: '字幕', image: '图片', other: '文件' }[f.kind] || '文件';
    const canPlay = f.kind === 'video' || f.kind === 'audio';
    return `
      <div class="file-row">
        <div class="file-kind ${kindCls}">${label}</div>
        <div class="file-main">
          <div class="file-name" title="${esc(f.path)}">${esc(f.name)}</div>
          <div class="file-sub"><span>${fmtBytes(f.length)}</span><span>${((f.progress || 0) * 100).toFixed(0)}%</span></div>
        </div>
        <div class="file-act">
          ${canPlay ? `<button class="mini-btn" data-act="play-file" data-idx="${f.index}">播放</button>` : ''}
          <button class="mini-btn" data-act="download-file" data-idx="${f.index}">下载</button>
        </div>
      </div>`;
  }).join('');

  const more = t.totalFiles > (t.files || []).length
    ? `<div class="muted" style="padding:12px 0">仅显示 ${(t.files || []).length} / ${t.totalFiles} 个文件</div>` : '';

  $('#drawerBody').innerHTML = `
    <div class="file-row" style="border-bottom:1px solid rgba(255,255,255,.08);padding-top:0">
      <div class="file-main">
        <div class="file-sub" style="font-size:11.5px">
          <span>总大小 ${fmtBytes(t.length)}</span>
          <span>分享率 ${(t.ratio || 0).toFixed(2)}</span>
        </div>
      </div>
      <div class="file-act">
        <button class="mini-btn" data-act="reveal">打开文件夹</button>
        <button class="mini-btn" data-act="copy">复制磁力</button>
      </div>
    </div>
    ${t.playable && t.playable.length ? `<div style="padding:14px 0 6px;display:flex;justify-content:space-between;align-items:center">
      <span class="muted">可播放媒体</span>
      <button class="mini-btn" data-act="play-first" style="background:rgba(138,99,255,.28);color:#fff">立即播放</button>
    </div>` : ''}
    <div style="padding:10px 0 6px" class="muted">文件列表</div>
    ${rows || '<div class="muted">正在获取文件列表…</div>'}
    ${more}`;
}

/* ---------------- 播放器 ---------------- */
const player = $('#player');
const video = $('#video');

function pickPlayable(hash, idx) {
  const t = state.torrents.find((x) => x.infoHash === hash);
  if (!t) return null;
  const all = [...(t.playable || []), ...(t.files || [])];
  return all.find((f) => Number(f.index) === Number(idx)) || null;
}

/* 把视频按原始比例塞进舞台并居中：竖版不裁切、左右留黑边 */
function fitStage() {
  const st = $('#stage');
  if (!st || !video.videoWidth || !video.videoHeight) return;
  const W = st.clientWidth || st.getBoundingClientRect().width;
  const H = st.clientHeight || st.getBoundingClientRect().height;
  if (!W || !H) return;
  const ar = video.videoWidth / video.videoHeight;
  let w = W;
  let h = W / ar;
  if (h > H) {
    h = H;
    w = H * ar;
  }
  video.style.width = `${Math.round(w)}px`;
  video.style.height = `${Math.round(h)}px`;
  video.style.objectFit = 'contain';
  video.style.objectPosition = 'center center';
  video.style.margin = 'auto';
  st.classList.toggle('is-vertical', video.videoHeight > video.videoWidth);
}

window.addEventListener('resize', () => fitStage());
document.addEventListener('fullscreenchange', () => setTimeout(fitStage, 60));

function openPlayer(hash, idx, { fallback = false } = {}) {
  const t = state.torrents.find((x) => x.infoHash === hash);
  const f = pickPlayable(hash, idx);
  if (!t || !f) return toast('文件不存在或尚未解析', 'err');
  if (!t.ready) {
    return toast('还没拿到元数据（0 个节点），暂时无法边下边播。等任务连上节点或补充 Tracker 后再点播放。', 'err');
  }

  Object.assign(state.player, { hash, idx: Number(idx), sub: f.sub ?? null, fallback });
  $('#playerName').textContent = f.name;
  $('#playerMeta').textContent = `${fmtBytes(f.length)} · ${t.name}`;
  $('#playerBg').style.backgroundImage = t.poster ? `url("${t.poster}")` : 'none';
  $('#player').hidden = false;
  $('#stageMsg').hidden = true;
  $('#playerFallback').hidden = true;
  $('#playerSpinner').hidden = false;

  loadPlayerSrc({ fallback });
  video.volume = Number($('#vol').value) || 1;
  video.play().catch(() => { $('#stageCenter').classList.remove('hide'); });
  showControls(true);
  if (document.documentElement.requestFullscreen && !document.fullscreenElement) {
    // 不强制全屏，交给用户
  }
}

function openLocalPlayer(id) {
  const it = (state.local || []).find((x) => x.id === id);
  if (!it) return toast('本地文件不存在', 'err');
  if (!it.exists) return toast('文件已被移动或删除', 'err');
  Object.assign(state.player, { hash: null, idx: null, localId: id, sub: null, fallback: false });
  $('#playerName').textContent = it.name;
  $('#playerMeta').textContent = `本地文件 · ${fmtBytes(it.size)}`;
  $('#playerBg').style.backgroundImage = 'none';
  $('#player').hidden = false;
  $('#stageMsg').hidden = true;
  $('#playerFallback').hidden = true;
  $('#playerSpinner').hidden = false;
  $('#stageCenter').classList.remove('hide');
  video.src = `/api/local/stream/${id}`;
  video.load();
  $$('track', video).forEach((el) => el.remove());
  video.volume = Number($('#vol').value) || 1;
  video.play().catch(() => {});
  showControls(true);
}

async function addLocalPaths(paths) {
  const list = (paths || []).filter(Boolean);
  if (!list.length) return;
  try {
    const res = await api('/api/local', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: list }),
    });
    const n = (res.added || []).length;
    toast(n ? `已加入媒体库 ${n} 个文件` : '这些文件已在媒体库里，或格式不支持', n ? 'ok' : 'err');
    await refresh();
  } catch (err) {
    toast(err.message, 'err');
  }
}

function loadPlayerSrc({ fallback }) {
  const { hash, idx } = state.player;
  const src = fallback ? `/api/transcode/${hash}/${idx}` : `/api/stream/${hash}/${idx}`;
  video.src = src;
  video.load();
  $$('track', video).forEach((el) => el.remove());
  if (!fallback && state.player.sub != null) {
    const track = document.createElement('track');
    track.kind = 'subtitles';
    track.label = '中文字幕';
    track.srclang = 'zh';
    track.src = `/api/subtitle/${hash}/${state.player.sub}`;
    track.default = true;
    video.appendChild(track);
    setTimeout(() => { try { video.textTracks[0].mode = 'showing'; } catch {} }, 600);
  }
  setPlayIcon(false);
  $('#stageCenter').classList.remove('hide', 'faded');
  video.play().catch(() => {});
}

function closePlayer() {
  player.hidden = true;
  video.pause();
  video.removeAttribute('src');
  video.load();
  state.player.hash = null;
  state.player.localId = null;
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
}

function showControls() {
  $('#controls').classList.remove('hide');
  $('.player-top').style.opacity = '1';
  $('#stage').classList.add('show-cursor');
  $('#stageCenter').classList.remove('faded');
  clearTimeout(state.player.hideTimer);
  state.player.hideTimer = setTimeout(() => {
    const playing = !video.paused && video.readyState >= 2 && !video.seeking;
    if (playing) {
      $('#controls').classList.add('hide');
      $('.player-top').style.opacity = '0';
      $('#stage').classList.remove('show-cursor');
      $('#stageCenter').classList.add('faded');
    }
  }, 2800);
}

/* 播放器事件 */
video.addEventListener('loadedmetadata', () => {
  /* 竖版/任意比例：始终等比完整显示并居中，不做裁切 */
  video.style.objectFit = 'contain';
  video.style.objectPosition = 'center center';
  fitStage();
  requestAnimationFrame(() => fitStage());
  setTimeout(fitStage, 120);
  $('#tDur').textContent = fmtTime(video.duration);
  $('#playerSpinner').hidden = true;
});
video.addEventListener('canplay', () => {
  $('#playerSpinner').hidden = true;
  $('#stageMsg').hidden = true;
});
video.addEventListener('waiting', () => {
  if (!video.paused) {
    $('#playerSpinner').hidden = false;
    showControls();
  }
});
video.addEventListener('stalled', () => showControls());
video.addEventListener('playing', () => {
  $('#playerSpinner').hidden = true;
  setPlayIcon(true);
  showControls();
});
video.addEventListener('pause', () => {
  setPlayIcon(false);
  $('#stageCenter').classList.remove('hide', 'faded');
  showControls();
});
video.addEventListener('error', () => {
  $('#playerSpinner').hidden = true;
  $('#stageCenter').classList.remove('hide');
  const msg = $('#stageMsg');
  msg.hidden = false;
  msg.innerHTML = state.player.fallback
    ? '该文件的编码仍无法在浏览器中解码。建议下载完成后用本地播放器（PotPlayer / VLC）播放。'
    : '当前封装/音轨可能不被浏览器支持。可尝试「兼容模式」（需本机已安装 ffmpeg），或下载后用本地播放器播放。';
  $('#playerFallback').hidden = state.player.fallback || !(state.config && state.config.ffmpegPath);
});
video.addEventListener('timeupdate', updateSeekUi);
video.addEventListener('progress', updateSeekUi);
video.addEventListener('volumechange', () => {
  $('#vol').value = video.muted ? 0 : video.volume;
});

const ICON_PLAY = '<path d="M8 5v14l11-7z"/>';
const ICON_PAUSE = '<rect x="6.5" y="5" width="4" height="14" rx="1.4"/><rect x="13.5" y="5" width="4" height="14" rx="1.4"/>';

/** 播放态：中间大按钮显示暂停双竖线；暂停态：显示播放三角。底部小按钮同步切换 */
function setPlayIcon(playing) {
  const small = $('#iconPlay');
  const big = $('#iconBig');
  if (small) small.innerHTML = playing ? ICON_PAUSE : ICON_PLAY;
  if (big) big.innerHTML = playing ? ICON_PAUSE : ICON_PLAY;
  const btn = $('#bigPlay');
  if (btn) {
    btn.title = playing ? '暂停' : '播放';
    btn.classList.toggle('is-playing', !!playing);
  }
}

function updateSeekUi() {
  const dur = video.duration || 0;
  const cur = video.currentTime || 0;
  const p = dur ? (cur / dur) * 100 : 0;
  $('#seekPlay').style.width = p + '%';
  $('#tCur').textContent = fmtTime(cur);
  if (dur && Number.isFinite(dur)) $('#tDur').textContent = fmtTime(dur);

  try {
    const b = video.buffered;
    if (b.length) {
      let end = 0;
      for (let i = 0; i < b.length; i++) if (b.start(i) <= cur + 0.5) end = Math.max(end, b.end(i));
      $('#seekBuffer').style.width = dur ? (end / dur) * 100 + '%' : '0%';
    }
  } catch {}

  const t = state.player.localId
    ? null
    : state.torrents.find((x) => x.infoHash === state.player.hash);
  if (state.player.localId) {
    $('#seekDl').style.width = '100%';
    return;
  }
  if (t) {
    $('#seekDl').style.width = Math.min(100, (t.progress || 0) * 100) + '%';
    $('#playerMeta').textContent = `${fmtBytes(t.downloaded)} / ${fmtBytes(t.length)} · 已缓存 ${((t.progress || 0) * 100).toFixed(1)}% · ↓${fmtSpeed(t.downloadSpeed)}`;
  }
}

/* 进度条拖拽 */
const seek = $('#seek');
let seeking = false;
function seekTo(e) {
  const rect = seek.getBoundingClientRect();
  const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
  if (video.duration) {
    video.currentTime = ratio * video.duration;
    $('#seekPlay').style.width = ratio * 100 + '%';
    $('#tCur').textContent = fmtTime(video.currentTime);
  }
}
seek.addEventListener('pointerdown', (e) => {
  seeking = true;
  seek.setPointerCapture(e.pointerId);
  seekTo(e);
});
seek.addEventListener('pointermove', (e) => { if (seeking) seekTo(e); });
seek.addEventListener('pointerup', (e) => { seeking = false; try { seek.releasePointerCapture(e.pointerId); } catch {} });

/* 播放器控件 */
$('#bigPlay').addEventListener('click', () => (video.paused ? video.play() : video.pause()));
$('#btnPlay').addEventListener('click', () => (video.paused ? video.play() : video.pause()));
$('#btnBack').addEventListener('click', () => { video.currentTime = Math.max(0, video.currentTime - 10); });
$('#btnFwd').addEventListener('click', () => { video.currentTime = Math.min(video.duration || 0, video.currentTime + 10); });
$('#btnMute').addEventListener('click', () => { video.muted = !video.muted; });
$('#vol').addEventListener('input', (e) => { video.volume = Number(e.target.value); video.muted = video.volume === 0; });
$('#btnPip').addEventListener('click', async () => {
  try {
    if (document.pictureInPictureElement) await document.exitPictureInPicture();
    else await video.requestPictureInPicture();
  } catch { toast('当前浏览器不支持画中画', 'err'); }
});
$('#btnFull').addEventListener('click', () => {
  if (!document.fullscreenElement) player.requestFullscreen().catch(() => toast('无法进入全屏', 'err'));
  else document.exitFullscreen();
});
const rates = [1, 1.25, 1.5, 2, 0.75];
let rateIdx = 0;
$('#btnRate').addEventListener('click', () => {
  rateIdx = (rateIdx + 1) % rates.length;
  video.playbackRate = rates[rateIdx];
  $('#btnRate').textContent = rates[rateIdx].toFixed(1).replace('.0', '') + '×';
});
$('#playerClose').addEventListener('click', closePlayer);
$('#playerFallback').addEventListener('click', () => {
  state.player.fallback = true;
  $('#stageMsg').hidden = true;
  $('#playerFallback').hidden = true;
  $('#playerSpinner').hidden = false;
  loadPlayerSrc({ fallback: true });
});
player.addEventListener('mousemove', () => {
  $('#stage').classList.add('show-cursor');
  showControls();
});

document.addEventListener('keydown', (e) => {
  if (!player.hidden) {
    if (['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName)) return;
    const k = e.key.toLowerCase();
    if (k === ' ') { e.preventDefault(); video.paused ? video.play() : video.pause(); showControls(); }
    else if (k === 'arrowleft') { video.currentTime = Math.max(0, video.currentTime - 10); showControls(); }
    else if (k === 'arrowright') { video.currentTime = Math.min(video.duration || 0, video.currentTime + 10); showControls(); }
    else if (k === 'arrowup') { e.preventDefault(); video.volume = Math.min(1, video.volume + 0.05); showControls(); }
    else if (k === 'arrowdown') { e.preventDefault(); video.volume = Math.max(0, video.volume - 0.05); showControls(); }
    else if (k === 'f') { $('#btnFull').click(); }
    else if (k === 'm') { video.muted = !video.muted; }
    else if (k === 'escape') { if (!document.fullscreenElement) closePlayer(); }
  }
});

/* ---------------- 事件绑定：列表 ---------------- */
$('#taskList').addEventListener('click', (e) => {
  const taskEl = e.target.closest('.task');
  if (!taskEl) return;
  const hash = taskEl.dataset.hash;
  const act = e.target.closest('[data-act]')?.dataset.act;
  const t = state.torrents.find((x) => x.infoHash === hash);
  if (!act) return openDrawer(hash);
  if (act === 'play') {
    const f = (t?.playable || [])[0];
    if (f) openPlayer(hash, f.index);
  } else if (act === 'toggle') toggleTask(hash);
  else if (act === 'retry') retryTask(hash);
  else if (act === 'diag') diagTask(hash);
  else if (act === 'detail') openDrawer(hash);
  else if (act === 'delete') deleteTask(hash);
});

$('#libraryGrid').addEventListener('click', async (e) => {
  const del = e.target.closest('[data-del-local]');
  if (del) {
    e.stopPropagation();
    try {
      await api(`/api/local/${del.dataset.delLocal}`, { method: 'DELETE' });
      toast('已从媒体库移除（文件仍在原处）', 'ok');
      refresh();
    } catch (err) { toast(err.message, 'err'); }
    return;
  }
  const card = e.target.closest('.lib-card');
  if (!card) return;
  if (card.dataset.local) openLocalPlayer(card.dataset.local);
  else openPlayer(card.dataset.hash, card.dataset.idx);
});

$('#addLocalBtn').addEventListener('click', async () => {
  if (!window.desktop || !window.desktop.pickMediaFiles) {
    return toast('浏览器版无法读取电脑路径，请用桌面版（Runge Torrent.exe）或把文件拖进窗口', 'err');
  }
  try {
    const paths = await window.desktop.pickMediaFiles();
    await addLocalPaths(paths);
  } catch (err) { toast(err.message, 'err'); }
});

$('#drawerBody').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const hash = state.drawerHash;
  const t = state.torrents.find((x) => x.infoHash === hash);
  const act = btn.dataset.act;
  if (act === 'play-file') openPlayer(hash, btn.dataset.idx);
  else if (act === 'play-first') {
    const f = (t?.playable || [])[0];
    if (f) openPlayer(hash, f.index);
  } else if (act === 'download-file') {
    window.open(`/api/download/${hash}/${btn.dataset.idx}`, '_blank');
  } else if (act === 'reveal') {
    try { await api('/api/reveal', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hash }) }); }
    catch (err) { toast(err.message, 'err'); }
  } else if (act === 'copy') {
    try {
      await navigator.clipboard.writeText(t?.magnet || '');
      toast('磁力链接已复制', 'ok');
    } catch { toast('复制失败，请手动选择', 'err'); }
  }
});

$('#drawerClose').addEventListener('click', closeDrawer);
$('#drawerMask').addEventListener('click', closeDrawer);

/* ---------------- 顶栏 ---------------- */
$('#addBtn').addEventListener('click', () => addMagnet());
$('#magnetInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') addMagnet(); });
$('#pasteBtn').addEventListener('click', async () => {
  try {
    const text = await navigator.clipboard.readText();
    if (text) {
      const t = text.trim();
      $('#magnetInput').value = t;
      if (/magnet:/i.test(t) || /[0-9a-fA-F]{40}/.test(t)) openMagnetPreview(t);
      else toast('剪贴板内容已填入');
    } else toast('剪贴板为空', 'err');
  } catch {
    toast('浏览器未授权读取剪贴板，请手动 Ctrl+V 粘贴', 'err');
    $('#magnetInput').focus();
  }
});
$('#openFileBtn').addEventListener('click', () => $('#fileInput').click());

/* 桌面端：网页里复制了磁力，程序自动接住并弹出预览 */
if (window.desktop?.onClipboardMagnet) {
  window.desktop.onClipboardMagnet((magnet) => openMagnetPreview(magnet));
}
$('#fileInput').addEventListener('change', (e) => {
  uploadTorrent(e.target.files[0]);
  e.target.value = '';
});

/* 拖拽添加 */
const addTileEl = $('#addLocalBtn');
if (addTileEl) {
  ['dragenter', 'dragover'].forEach((ev) => addTileEl.addEventListener(ev, () => addTileEl.classList.add('drag-over')));
  ['dragleave', 'drop'].forEach((ev) => addTileEl.addEventListener(ev, () => addTileEl.classList.remove('drag-over')));
}
['dragenter', 'dragover'].forEach((ev) => window.addEventListener(ev, (e) => {
  e.preventDefault();
  document.body.style.outline = '2px dashed rgba(138,99,255,.5)';
  document.body.style.outlineOffset = '-8px';
}));
['dragleave', 'drop'].forEach((ev) => window.addEventListener(ev, (e) => {
  e.preventDefault();
  document.body.style.outline = 'none';
}));
window.addEventListener('drop', async (e) => {
  const files = [...(e.dataTransfer.files || [])];
  if (files.length) {
    const torrents = files.filter((f) => f.name.toLowerCase().endsWith('.torrent'));
    const media = files.filter((f) => !f.name.toLowerCase().endsWith('.torrent'));
    if (torrents.length) torrents.forEach((f) => uploadTorrent(f));
    if (media.length) {
      const paths = media
        .map((f) => (window.desktop && window.desktop.pathForFile ? window.desktop.pathForFile(f) : ''))
        .filter(Boolean);
      if (paths.length) addLocalPaths(paths);
      else toast('浏览器版读不到本地路径，请用桌面版拖入，或用「添加本地文件」', 'err');
    }
    return;
  }
  const text = e.dataTransfer.getData('text');
  if (text) addMagnet(text);
});

/* ---------------- 视图切换 ---------------- */
$$('.nav-item').forEach((btn) => btn.addEventListener('click', () => {
  state.view = btn.dataset.view;
  $$('.nav-item').forEach((b) => b.classList.toggle('active', b === btn));
  for (const v of ['transfers', 'library', 'settings']) $(`#view-${v}`).hidden = v !== state.view;
  if (state.view === 'settings') loadConfig();
}));

$$('.seg-btn').forEach((btn) => btn.addEventListener('click', () => {
  state.filter = btn.dataset.filter;
  $$('.seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
  $('#taskList').dataset.sig = '';
  renderTasks();
}));

/* ---------------- 设置 ---------------- */
async function loadConfig() {
  try {
    const c = await api('/api/config');
    state.config = c;
    $('#downloadPath').value = c.downloadPath;
    $('#downLimit').value = c.downloadLimitKB || 0;
    $('#upLimit').value = c.uploadLimitKB || 0;
    $('#infoPort').textContent = `http://127.0.0.1:${c.port}`;
    $('#infoTrackers').textContent = `${(c.trackers || []).length} 个（含内置公共 Tracker）`;
    if (document.activeElement !== $('#extraTrackers')) $('#extraTrackers').value = c.extraTrackers || '';
    $('#infoFfmpeg').textContent = c.ffmpegPath || '未检测到（不影响下载与常规播放）';
    $('#infoVersion').textContent = `v${c.version} · Node ${c.node}`;
  } catch (err) {
    toast(err.message, 'err');
  }
  try {
    const s = await api('/api/stats');
    const net = document.getElementById('infoNet');
    if (net) {
      net.textContent = s.dhtNodes > 0
        ? `DHT ${s.dhtNodes} 节点 · ${s.peers} 个连接 · 端口 ${s.torrentPort}`
        : `DHT 受限（UDP 被封）· Tracker 直连 · ${s.peers} 个连接`;
    }
  } catch {}
}
$('#savePathBtn').addEventListener('click', async () => {
  try {
    await api('/api/config', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ downloadPath: $('#downloadPath').value }),
    });
    toast('下载目录已更新', 'ok');
    loadConfig();
  } catch (err) { toast(err.message, 'err'); }
});
$('#saveLimitBtn').addEventListener('click', async () => {
  try {
    await api('/api/config', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ downloadLimitKB: Number($('#downLimit').value) || 0, uploadLimitKB: Number($('#upLimit').value) || 0 }),
    });
    toast('限速已保存', 'ok');
  } catch (err) { toast(err.message, 'err'); }
});
$('#saveTrackerBtn').addEventListener('click', async () => {
  try {
    await api('/api/config', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ extraTrackers: $('#extraTrackers').value }),
    });
    toast('Tracker 已保存，新任务立即生效', 'ok');
    loadConfig();
  } catch (err) { toast(err.message, 'err'); }
});
$('#revealBtn').addEventListener('click', async () => {
  try { await api('/api/reveal', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); }
  catch (err) { toast(err.message, 'err'); }
});

/* ---------------- 桌面端：自绘标题栏 ---------------- */
if (window.desktop && window.desktop.isDesktop) {
  const tb = $('#titlebar');
  tb.hidden = false;
  document.body.classList.add('is-desktop');
  $('#tbMin').addEventListener('click', () => window.desktop.minimize());
  $('#tbMax').addEventListener('click', () => window.desktop.toggleMaximize());
  $('#tbClose').addEventListener('click', () => window.desktop.close());
  $('.tb-drag').addEventListener('dblclick', () => window.desktop.toggleMaximize());
  $('.tb-brand').addEventListener('dblclick', () => window.desktop.toggleMaximize());
  window.desktop.onMaximizeChange?.((isMax) => {
    $('#tbMax').innerHTML = isMax
      ? '<svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="2.2" y="3.4" width="6.4" height="6.2" rx="1.2"/><path d="M4 3.4V2.6c0-.6.4-1 1-1h4.4c.6 0 1 .4 1 1V7c0 .6-.4 1-1 1h-.8"/></svg>'
      : '<svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="2.4" y="2.4" width="7.2" height="7.2" rx="1.4"/></svg>';
  });
}

/* ---------------- 启动 ---------------- */
loadConfig();
refresh().then(() => { startPolling(); applyHash(); });

/* 深链：#settings / #library / #play=<infoHash>/<index> */
function applyHash() {
  const h = location.hash.replace(/^#/, '');
  if (!h) return;
  if (h === 'settings' || h === 'library') {
    const btn = $(`.nav-item[data-view="${h}"]`);
    if (btn) btn.click();
  } else if (h.startsWith('play=')) {
    const [hash, idx] = h.slice(5).split('/');
    if (hash && idx != null) openPlayer(hash, idx);
  }
}
window.addEventListener('hashchange', applyHash);

document.addEventListener('visibilitychange', () => {
  if (document.hidden) clearInterval(pollTimer);
  else { refresh(); startPolling(); }
});
