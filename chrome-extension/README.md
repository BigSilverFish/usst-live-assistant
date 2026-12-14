# USST 课程直录播助手 (Chrome Manifest V3 插件)

基于跨端共享核心 [`shared/usst-live-core`](../shared/usst-live-core) 构建的纯轻量桌面端 Chrome 扩展（不含浏览器端 WASM 运行时，安装体积 **< 0.4 MB**），用于在 `live.usst.edu.cn` 网页端实现：

1. **录播与直播导出 & 纯 JS MP4 音轨分离**
   - 自动嗅探 `MP4` / `HLS (.m3u8)` / `HTTP-FLV` 与多机位（PPT 大屏采集卡、教师视角、电子白板、合成通道），支持选集切换与 SPA 路由刷新。
   - 支持 HLS 分片并发拉取 + AES-128 解密 + `showSaveFilePicker` 流式写盘，以及纯前端 **仅导音频** `.m4a`（支持 RFC 9110 HTTP Multi-Range 与流式剥离视频帧）。
2. **实时直录播字幕 & 离线精准对齐字幕**
   - 使用 `chrome.tabCapture` + Offscreen `AudioWorklet` 捕获标签页音频并回接扬声器，在视频上方（支持全屏同步与可逆去水印）渲染可拖拽 Shadow DOM 字幕条。
   - 支持 **一键离线生成整课对齐 `.srt` 字幕** 并按课程缓存复用（再按 `Alt + Shift + S` 或右键即可直接复用随进度条同步播放）。
3. **外部 ASR 接口接入（支持本机 / 局域网免 API Key 与云端真流式）**
   - **本机 / 局域网 GPU `vLLM Qwen3-ASR-1.7B`（OpenAI 兼容接口 · 免费高精度）**：支持 `127.0.0.1`、`localhost` 与私网局域网 IP（`192.168.x.x`、`10.x.x.x`、`172.16–31.x.x`、`*.local`）**免填 API Key** 直连，自带 1.4s 实时预览与离线 3 路并发。
   - **阿里云百炼 `qwen3-asr-flash-realtime`（300ms 真流式）**：填写百炼 API Key，自动注入 WebSocket 鉴权头。
   - 亦支持本机/局域网 `whisper.cpp`、Sherpa-ONNX WebSocket、硅基流动 (`SenseVoiceSmall`)、Groq、OpenAI 与 Deepgram。
4. **AI 字幕润色 & 一键生成课堂讲义 `.md`**
   - 接入校内免费大模型平台 (`ai.usst.edu.cn`) 一键同步 Key 及主流大模型网关，支持专业热词上下文提示与防幻觉清洗。

---

## 本地加载与校验

1. 打开 Chrome 浏览器，访问 `chrome://extensions/`。
2. 打开右上角 **开发者模式**，点击 **加载已解压的扩展程序**，直接选择 `chrome-extension/` 目录（**无需 `npm install` 或下载 WASM**）。
3. 开发者本地修改共享核心后，可运行校验：
   ```bash
   node shared/usst-live-core/scripts/sync-targets.mjs --chrome
   node --test shared/usst-live-core/tests/*.test.mjs
   node chrome-extension/scripts/validate-extension.mjs
   ```
4. **关闭侧边栏继续出字幕**：在课程页按 **`Alt + Shift + S`**，或右键 → **「USST 实时字幕：开启 / 停止（后台常驻）」**。
