# USST 课程直录播助手 (USST Live Assistant)

面向上海理工大学智慧录播平台（`https://live.usst.edu.cn`）的 Chrome Manifest V3 扩展与跨端共享核心，提供多机位录播/直播导出、纯前端音轨分离、离线全视频精准对齐字幕与实时流式字幕。

---

## 核心功能

1. **多机位录播与直播导出**
   - 自动嗅探 `MP4`、`HLS (.m3u8)`、`HTTP-FLV` 与多机位课程流（PPT 大屏采集卡、教师全景/特写、电子白板、合成通道），支持课程选集识别切换与 SPA 路由变化自动刷新流缓存。
   - HLS 分片并发拉取 + `AES-128` 解密 + `showSaveFilePicker` 流式写盘，避免长课程内存溢出。
   - 支持直播 HTTP-FLV 边看边录与标签页音视频录制兜底。

2. **纯 JS MP4 音轨分离与「仅导音频」(`.m4a`)**
   - 内置零依赖 ISO BMFF 解析器与 `.m4a` 重封装器，支持 `moov` 前置/后置、32-bit `stco` 与 64-bit `co64`。
   - 优先探测 **RFC 9110 HTTP Multi-Range**（只下载 ~10% 纯音轨字节）；若对象存储不支持多区间，自动无缝切换流式剥离视频帧（仅在内存保留纯音轨）。

3. **离线全视频精准对齐字幕 + 自动缓存复用**
   - 一键对点播 MP4 或本地视频/音频文件按能量底噪与静音低谷分段转写，生成与视频时间轴严格对齐的 `.srt` 字幕。
   - 生成或导入后自动按课程路径/课名缓存（最多保留 12 节课程，LRU 淘汰）。后续刷新或重开同一节课时，直接按 `Alt + Shift + S`、右键菜单或侧边栏按钮即可以绿底 **`SRT`** 角标复用对齐字幕随进度条同步播放，不再重复开启流式语音识别。

4. **实时流式字幕 & 逐字稿笔记**
   - 通过 `chrome.tabCapture` + Offscreen `AudioWorklet` 捕获标签页音频并回接扬声器（不静音、不收环境杂音），在视频上方（支持全屏同步）渲染可拖拽 Shadow DOM 字幕条。
   - 侧边栏支持实时检索、点击时间戳跳转进度，以及导出 `.srt` / `.vtt` / `.txt` / `.md`。
   - 支持 6 种 ASR 引擎：
     - **浏览器内置离线（免本地服务）**：Sherpa-ONNX 帧级流式 WASM（默认中文极速 ~24 MB，可选中英双语 ~189 MB）与 Whisper WASM/WebGPU。
     - **本机 GPU 离线 `vLLM Qwen3-ASR-1.7B`**：完全免费、高精度。
     - **阿里云百炼 `qwen3-asr-flash-realtime`**：300ms 真流式低延迟。
     - 兼容本机 `whisper.cpp`、Sherpa-ONNX WebSocket、硅基流动 (`SenseVoiceSmall`)、Groq、OpenAI 与 Deepgram。

5. **AI 字幕润色 & 一键生成课堂讲义（支持免费校内平台）**
   - 侧边栏支持 **「✨ AI 润色 / 还原原文」**、课程专业热词上下文提示与 ASR 重复幻觉/噪音清洗。
   - 内置 **上理免费大模型平台 (`ai.usst.edu.cn`) 一键同步 API Key**，支持 **「📝 生成讲义 .MD」**，自动提炼带 `[MM:SS]` 时间锚点与 LaTeX 公式的结构化课堂讲义（亦兼容 `aiapi.usst.edu.cn`、DeepSeek、阿里云百炼、硅基流动、OpenAI 及本机 Ollama / vLLM）。

6. **后台常驻与观看增强**
   - 关闭侧边栏仍可持续出字幕；支持课程页快捷键 **`Alt + Shift + S`** 与 **右键 →「USST 实时字幕：开启 / 停止（后台常驻）」**。
   - 内置全屏窗口自动同步与默认开启的可逆页面去水印。

---

## 安装方式

### 方式一：普通用户直接安装（推荐，免装 Node.js）

1. 前往 GitHub 仓库右侧 **Releases**，下载最新的 `usst-live-assistant-v0.1.0.zip`。
2. 解压压缩包到本地固定目录（解压后不要删除该文件夹）。
3. 打开 Chrome 浏览器访问 `chrome://extensions/`，开启右上角 **开发者模式**。
4. 点击 **加载已解压的扩展程序**，选择解压后的 `usst-live-assistant/` 文件夹（内含 `manifest.json`）。
5. 打开 `https://live.usst.edu.cn/` 任意直播或点播课程，点击工具栏插件图标打开侧边栏即可使用。

### 方式二：开发者从源码构建

> 仓库本身不包含约 94 MB 的第三方 WASM 二进制运行时文件；首次构建需运行初始化脚本自动拉取。前置依赖：**Node.js >= 20**。

```bash
git clone https://github.com/BigSilverFish/usst-live-assistant.git
cd usst-live-assistant

# 同步共享核心并拉取 Sherpa-ONNX / Whisper 本地 WASM 运行时
npm run setup

# 运行核心单测与扩展清单/CSP 校验
npm test
npm run validate
```

校验通过后，在 Chrome 的 `chrome://extensions/` 中打开 **开发者模式** → **加载已解压的扩展程序** → 选择仓库内的 `chrome-extension/` 目录。

如需本地生成可分发的 Release ZIP 包（自动排除 `node_modules/` 与开发脚本）：

```bash
# 完整版（含本地 Sherpa-ONNX / Whisper WASM 离线引擎）
npm run pack
# 输出：dist/usst-live-assistant-v0.1.0.zip

# 精简本体源码版（不含第三方 ~94MB WASM，适合仅用在线/局域网/本机 vLLM 接口）
npm run pack:lite
# 输出：dist/usst-live-assistant-v0.1.0-lite.zip (~98 KB)
```

---

## 推荐 ASR 配置速查

| 场景 | 推荐引擎 | 说明 |
| :--- | :--- | :--- |
| 开箱即用免配置 | **Sherpa-ONNX 流式 WASM**（默认） | 首次使用通过 `hf-mirror.com` 自动缓存模型到浏览器，无需 API Key 或本地服务 |
| 本机独显高精度免费 | **本机 GPU · `vLLM Qwen3-ASR-1.7B`** | 4GB+ 显存推荐，兼顾离线整课对齐字幕并发转写与实时预览 |
| 云端低延迟流式 | **阿里云百炼 `qwen3-asr-flash-realtime`** | 填写百炼 API Key 后通过 MV3 `declarativeNetRequest` 自动鉴权 |

本机启动 `vLLM Qwen3-ASR-1.7B` 示例（WSL2 / Linux）：

```bash
pip install "vllm[audio]"
vllm serve Qwen/Qwen3-ASR-1.7B --max-model-len 4096 --gpu-memory-utilization 0.85 --port 8000
```

在扩展「设置与诊断」中选择预设 **`本机 GPU · vLLM Qwen3-ASR-1.7B`**（API Key 留空），点击 **测试连接** 确认连通即可。

---

## 使用提示

- **多机位音频说明**：课程点播的「PPT / 采集卡」视角通常不含人声音轨；使用 **「对齐字幕」** 或 **「仅导音频」** 时，请选择 **「教师全景 / 教师特写」** 对应的 MP4 流。
- **隐私与数据安全**：所有 API Key、模型缓存与字幕缓存均仅保存在本机浏览器存储中，不会向任何第三方收集或上传个人凭据。

---

## 目录结构

```text
usst-live-assistant/
├── shared/usst-live-core/   # 跨端共享核心（协议解析、MP4 音轨分离、VAD、字幕存储与导出）及单元测试
├── chrome-extension/        # Chrome Manifest V3 扩展源码、Side Panel、Offscreen ASR 与图标
├── scripts/pack-release.mjs # 一键校验并生成 Release ZIP 安装包脚本
├── package.json             # 根工作区脚本（setup / sync / test / validate / pack）
├── LICENSE                  # MIT 开源协议
└── README.md
```

## 开源协议

基于 [MIT License](LICENSE) 开源。本工具仅用于个人学习辅助，请遵守学校教学资源管理规定。
