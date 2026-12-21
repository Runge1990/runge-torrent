# Runge Torrent

[![Build & Release](https://github.com/Runge1990/runge-torrent/actions/workflows/release.yml/badge.svg)](https://github.com/Runge1990/runge-torrent/actions/workflows/release.yml)
[![Release](https://img.shields.io/github/v/release/Runge1990/runge-torrent?label=release)](https://github.com/Runge1990/runge-torrent/releases/latest)
[![License: AGPL v3](https://img.shields.io/badge/license-AGPL--3.0%20%2B%20commercial-blue)](./LICENSE)

**Windows 桌面版磁力 / 种子下载器 + 边下边播播放器**，紫蓝色系深色界面。
本地 BitTorrent 内核，磁力链接复制后自动识别、先看文件清单再选要下的、指哪存哪，**边下边播不用等整片**。

个人 / 开源商用免费；**闭源商用需商业授权**（双许可，详见 [LICENSE](./LICENSE) 与 [COMMERCIAL-LICENSE.md](./COMMERCIAL-LICENSE.md)）。

> **不想自己编译？** 去 [Releases](https://github.com/Runge1990/runge-torrent/releases/latest) 下载
> `RungeTorrent-<版本>-win-x64-portable.zip`，解压双击 `Runge Torrent.exe` 即用（已内置 Node 运行时）。
> 每个 `v*` 标签由 GitHub Actions 自动打包发布，详见 [.github/workflows/release.yml](.github/workflows/release.yml)。

![传输列表](docs/screenshot-transfers.png)

## 特性

- **真实 BT 下载**：DHT + Tracker + PEX，支持磁力链接、40 位 info hash、`.torrent` 文件、拖拽添加
- **复制即识别**：软件开着时，复制磁力链接自动弹预览，列出全部文件 → 勾选要下的 → 选保存路径 → 开始
- **边下边播**：HTTP Range 流式读取，已缓存分片直接喂给播放器，进度条蓝色段就是可播区间
- **元数据秒开**：本地种子缓存 + 在线种子源与 P2P 双路抢答，无 `dn` / 无 tracker 的裸 hash 也能解析
- **播放器**：自定义控制条（播放/暂停图标随状态切换、±10 秒、音量、倍速、画中画、全屏、字幕），键盘快捷键
- **竖版视频不裁切**：按原始宽高比等比缩放居中，左右留黑边，绝不放大截掉画面
- **媒体库**：下载完成 + 手动添加的本地视频/音频集中展示；本地文件按原路径流式播放，不复制不转存
- **多文件任务**：按文件播放或单独下载，媒体分片优先、默认顺序下载
- **任务管理**：暂停 / 继续、移除（保留文件）、打开文件夹、复制磁力、重试、诊断
- **设置**：下载目录、上下行限速、Tracker 补充、运行状态（DHT 节点 / 连接数 / 端口）
- **断点续传**：重启自动恢复未完成任务并校验已有分片
- **绿色便携**：内置 Node 运行时，整个文件夹拷贝到别的 Windows 电脑可直接运行

![媒体库](docs/screenshot-library.png)
![设置](docs/screenshot-settings.png)

## 下载 / 安装

本仓库只含源码。两种用法：

**A. 自己打包（推荐）**

```bash
git clone https://github.com/Runge1990/runge-torrent.git
cd runge-torrent
npm install
npm start          # 开发模式直接跑桌面版
npm run dist       # 打包出 dist/Runge Torrent-win32-x64/
```

**B. 只跑内核 + 浏览器界面**

```bash
npm install
npm run web        # 打开 http://127.0.0.1:7777/
```

**C. 发版（自动打包 + Release）**

```bash
# 改完 package.json 里的 version 后
git tag -a v1.2.22 -m "Runge Torrent 1.2.22"
git push origin v1.2.22
```

推 tag 后 GitHub Actions 会自动：装依赖 → 下载便携 Node 运行时 → electron-packager 打包 →
注入 `runtime/node.exe` → **真实拉起打包后的服务校验 `/api/config`** → 压缩成
`RungeTorrent-<版本>-win-x64-portable.zip` → 发布 Release。
也可以手动在 Actions 页点 `Run with workflow_dispatch`（勾 `with_ffmpeg` 会额外塞进 ffmpeg.exe）。

> 打包需要本机可执行 Electron；`npm run dist` 等价于
> `electron-packager . "Runge Torrent" --platform=win32 --arch=x64 --icon=public/assets/icon.ico --out=dist --overwrite --no-asar`
> 便携版把 `runtime/node.exe`（Node 22）放进包里，启动时用独立 node 进程跑下载内核 —— Electron 内置的 Node 会让 WebTorrent 崩，这是刻意的架构选择。

## 用法

1. 顶部粘贴磁力（`magnet:?xt=urn:btih:…`）或 40 位 hash，回车；也可点「种子文件」或直接把 `.torrent` 拖进窗口。
2. 弹出的预览里勾选要下的文件、确认保存目录，点开始。
3. 任务卡上点 **边下边播**，已缓存部分在进度条上显示为蓝色，拖动进度条会跳到对应分片。
4. 点标题进抽屉：全部文件列表、单文件播放/下载、打开下载目录、复制磁力。
5. 下载完成的影音自动进「媒体库」；也可在媒体库手动添加本地文件。
6. 深链：`#library`、`#settings`、`#play=<infoHash>/<文件序号>`。

## 目录结构

```
runge-torrent/
├─ .github/workflows/release.yml  ← 打 tag 自动打包 Windows 便携版并发布 Release
├─ desktop/
│  ├─ main.js            ← Electron 主进程：无边框窗口、窗口控制、内核进程管理与自动重启
│  └─ preload.cjs        ← 预加载：选目录 / 选文件 / 剪贴板磁力事件
├─ server.js             ← 本地服务：Express + WebTorrent（下载、边下边播、转码、预览、诊断）
├─ public/
│  ├─ index.html / styles.css / app.js
│  └─ assets/            ← PNG 图标 + 多尺寸 ico
├─ tools/make-ico.ps1    ← 由 PNG 生成 Windows 多尺寸 ico
└─ package.json
```

运行时数据（任务状态、配置、种子缓存、封面、日志）写在应用目录的 `data/`，下载默认落在 `downloads/`。

## 播放能力

| 封装 / 编码 | 直接播放 | 说明 |
| --- | --- | --- |
| MP4（H.264 + AAC） | ✅ | 最稳 |
| MKV（H.264 + AAC） | ⚠️ 多数可播 | 取决于封装支持 |
| H.265 / HEVC / AV1 | ❌ 多数不可播 | 用「兼容模式」（ffmpeg 转码）或外部播放器 |
| AC3 / DTS 音轨 | ❌ | 兼容模式把音轨转 AAC |
| MP3 / FLAC / M4A / WAV | ✅ | 音乐任务同样可播 |

「兼容模式」与封面缩略图需要 ffmpeg：放到包内 `runtime/ffmpeg.exe` 或 PATH 中即可自动检测，缺失不影响下载与常规播放。

## 常见问题

**一直「获取元数据」、节点数为 0？**
先看左下角状态：显示「DHT 受限 · Tracker 直连」说明当前网络封了 UDP（公司网、校园网、部分运营商），DHT 用不了只能靠 Tracker。此时：确认没设限速（0 = 不限速）→ 在「设置 → Tracker 补充」贴自己的 tracker → 换网络（手机热点）对比 → 换一个热门种子验证。

**能下但很慢？** BT 速度取决于做种人数。只有 1–2 个种子的冷门资源几百 KB/s 属正常；热门种子可跑满带宽。

**显示「暂无做种者」？** 说明已连上 swarm 但当前没有可用做种者给你数据，属于种子本身的状态，不是软件问题。

**端口被占用？** 服务会自动顺延端口，桌面端自动选择可用端口。

**恢复出厂设置？** 关闭程序后清空 `data/` 与 `downloads/`。

## 隐私与合规

- 服务只监听 `127.0.0.1`，无任何云端上传；任务、配置、文件全部留在本机。
- 本工具仅提供 BitTorrent 协议下载与本地播放的技术能力，**不内置、不索引、不提供任何内容源**。请只下载你有权获取的内容，并遵守所在地区法律法规；下载内容与使用行为由使用者自行负责。

## 授权

本项目采用 **AGPL-3.0 + 商业授权** 双许可：

- **个人 / 开源商用：免费** —— 按 [AGPL-3.0](./LICENSE) 使用即可，纯开源自用或愿意开源修改版都不花钱；
- **闭源商用：需购买商业授权** —— 集成进闭源产品、内部私有部署、SaaS、OEM、贴牌、随硬件/课程/会员交付等不愿开源的情形，请走 [COMMERCIAL-LICENSE.md](./COMMERCIAL-LICENSE.md)；
- 授权咨询：GitHub [@Runge1990](https://github.com/Runge1990) 或公众号「AI长沙学爸」。

第三方组件（Electron、WebTorrent、Express 等）保留各自原有开源许可（主要为 MIT），不受本项目许可影响。

---

v1.2.21
