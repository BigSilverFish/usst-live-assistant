# USST 课程直录播助手 (Chrome Manifest V3 插件)

基于跨端共享核心 [`shared/usst-live-core`](../shared/usst-live-core) 构建的桌面端 Chrome 扩展，用于在 `live.usst.edu.cn` 网页端实现：

1. **录播与直播导出**
   - 自动嗅探 `MP4` / `HLS (.m3u8)` / `HTTP-FLV` 与 `/v1/course_vod_videoinfos` 多机位（PPT 大屏采集卡、教师视角、电子白板、合成通道）。
   - 支持 HLS 分片并发拉取 + AES-128 解密 + `showSaveFilePicker` 流式写盘（避免长课程大文件内存溢出）。
   - 支持直播流边看边录（FLV 直录）与标签页媒体录制兜底。
2. **实时直录播字幕 & 逐字稿笔记**
   - 优先探测平台原生字幕（`.vtt` / `.srt` / JSON 字幕数组）。
   - 使用 `chrome.tabCapture` + Offscreen `AudioWorklet` 捕获标签页音频并回接扬声器（不静音、不收环境杂音），在视频上方（支持全屏）渲染可拖拽 Shadow DOM 字幕条。
   - 侧边栏提供实时检索、点击时间戳跳转播放进度，以及一键导出 `.srt` / `.vtt` / `.txt` / `.md`。
3. **多种高精度 ASR 语音识别路线**
   - **阿里云百炼 `qwen3-asr-flash-realtime`（300ms 真流式 · 顶级精度）**：在「设置与诊断」选择该模式或预设并填入百炼 API Key，扩展会通过 MV3 `declarativeNetRequest` 会话规则自动注入 WebSocket `Authorization` 鉴权头，支持中文/中英混讲与标点断句。
   - **本机 GPU 离线 `Qwen3-ASR-1.7B`（完全免费 · 最高离线精度）**：若本机有独显（4GB+ 显存），可用 vLLM 启动本地 OpenAI 兼容服务端：
     ```bash
     pip install "vllm[audio]"
     vllm serve Qwen/Qwen3-ASR-1.7B --max-model-len 4096 --gpu-memory-utilization 0.85 --port 8000
     ```
     在侧边栏预设中选择 **`本机 GPU · vLLM Qwen3-ASR-1.7B`**（API Key 留空），插件会自动启用自适应底噪 VAD + 1.4s 实时预览。
   - **开箱即用 · 浏览器内离线（免本地程序）**：内置 **Sherpa-ONNX 帧级流式 WASM**（默认 ~24MB 中文 / 可选 189MB 中英双语）与 **Whisper WASM/WebGPU**，通过 `hf-mirror.com` 缓存使用。
   - 也保留支持本机 `whisper.cpp`、Sherpa-ONNX WebSocket、硅基流动 (`SenseVoiceSmall`)、Groq、OpenAI 与 Deepgram 等引擎。

---

## 本地加载与调试

1. （若需重新拉取/更新离线 WASM 运行时或同步共享核心）
   ```bash
   node shared/usst-live-core/scripts/sync-targets.mjs --chrome --icons
   cd chrome-extension && npm install --ignore-scripts && npm run setup:offline-asr && npm run setup:sherpa-wasm
   ```
2. 打开 Chrome 浏览器，访问 `chrome://extensions/`。
3. 打开右上角 **开发者模式**，点击 **加载已解压的扩展程序**，选择本仓库的 `chrome-extension/` 目录。
4. 登录并打开 `https://live.usst.edu.cn/` 任意直播或点播课程，点击工具栏插件图标即可打开侧边栏。
5. **关闭侧边栏继续出字幕**：若需关闭侧边栏后字幕依然在视频上方常驻运行，请在课程页面直接按快捷键 **`Alt + Shift + S`**，或在页面上 **右键 →「USST 实时字幕：开启 / 停止（后台常驻）」**（也可先在课程页点击一次工具栏扩展图标再在侧栏点击「开启实时字幕」）。再次打开侧边栏会自动同步后台期间产生的完整逐字稿。

## Phase 0 协议诊断用法

进入 **设置与诊断** 标签页，在点播和直播页面各点击一次播放后，点击 **复制 JSON** 即可得到脱敏后的媒体流格式、原生字幕接口与 CORS 头信息，可直接用于后续 Android 端 [`LiveExportService` / `LiveAudioPipeline`] 适配。
