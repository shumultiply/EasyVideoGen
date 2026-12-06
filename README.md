<p align="center">
  <img src="./packages/assets/logo.svg" width="96" alt="EasyVideoGen" />
</p>

<h1 align="center">EasyVideoGen</h1>

<p align="center">从一句话想法到成片 — 全程由你掌控<br />
Agent 推进流水线 — 关键时刻随时在画布与时间轴上手动介入。</p>

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License" /></a>
  <img src="https://img.shields.io/badge/Windows-x64-0078D4.svg" alt="Windows" />
  <img src="https://img.shields.io/badge/macOS-arm64%20%7C%20x64-000000.svg" alt="macOS" />
</p>

<p align="center">
  <a href="./README.en.md">English</a> · <a href="#一项目简介">简介</a> · <a href="#四核心能力">核心能力</a> · <a href="#六插件体系">插件体系</a> ·  <a href="#八致谢">致谢</a>
</p>


---

## 一、项目简介

从一句话想法到成片 — 全程由你掌控。  
Agent 推进流水线 — 关键时刻随时在画布与时间轴上手动介入。

它不是一个"一键生成"的黑盒，而是一个**可以干预的创作工作台**：AI Agent 负责推进流程，
你随时能在无限画布上检查、替换、重跑单个节点；在时间轴上精确剪辑；在工作台查看多平台流量情况。

**设计原则：**

- **本地优先** — 项目、画布、素材、会话、时间轴全部保存在你选择的工作目录，不上传服务端；
- **模型自选** — 不预置默认媒体供应商，文本 / 图片 / 视频模型全部由你自行配置；
- **无遥测** — 不内置任何数据上报；
- **可扩展** — 节点、工具、扩展、技能、团队五类插件，均可在运行时安装与启停。

### 成片工作流程一览

```mermaid
flowchart LR
    A["💡 一句话想法"] --> B["🤖 Agent 规划"]
    B --> C["📝 剧本 / 分镜"]
    C --> D["🖼️ 关键帧生成"]
    D --> E["🎬 视频片段生成"]
    E --> F["🎞️ 多轨时间轴"]
    F --> G["📦 FFmpeg 导出 MP4"]
    B -.-> H["🎨 无限画布<br/>随时介入"]
    D -.-> H
    E -.-> H
    H -.-> F
```

---

## 二、特性亮点

| 能力 | 说明 |
| --- | --- |
| **对话式 AI Agent** | 主 Agent 直接推进制作流程，按卡片向你确认方向、画幅、模型、生成路线与预算 |
| **无人值守模式** | 开启后 Agent 可自主连续多轮推进，付费动作有预算阈值与能力复核，比例冲突时阻断导出而非替你决定 |
| **多轨时间轴** | 视频 / 音频 / 字幕多轨剪辑，拖拽、裁剪、分割、变速、转场，实时预览 |
| **素材库** | 全局资产库与工作区素材分离，支持角色、场景、道具归档与跨项目导入 |
| **插件体系** | 节点 / 工具 / 扩展 / 技能 / 团队五类插件，构建为单文件产物，运行时热加载 |
| **多端发行** | Windows / macOS（含 Intel） |

---

## 三、普通用户使用指南

### 1. 安装与首次启动

1. 安装对应系统的 EasyVideoGen：
   - **Windows**：运行 `EasyVideoGen-<版本>-Setup.exe`；
   - **macOS**：打开 DMG，将 `EasyVideoGen.app` 拖入「应用程序」；
2. 启动应用。
3. 在「设置 → 模型供应商」中配置你自己的文本、图片或视频模型。
   不同模型需要的 API Key 和能力不同，按页面提示填写。

> **没有默认供应商。** EasyVideoGen 不内置任何可直接使用的媒体模型，首次使用必须先完成配置。

### 2. 做一个视频

1. 新建项目并选择保存目录；取消选择目录不会创建项目，也不会报错。
2. 在主 Agent 中直接说出你的想法，例如：「给我做一个 15 秒、节奏紧凑的学习机宣传视频」。
3. 按卡片选择剧情方向、画幅、模型、生成路线、声音和预算。没有特殊要求时，可以先采用推荐方案。
4. Agent 会依次准备剧本、关键帧、视频和时间轴。你只需在需要决定内容、费用或是否采用结果时做选择。
5. 在画布检查图片和视频；在时间轴预览拼接效果，必要时拖动片段、裁剪、添加音频或文字。
6. 预览满意后导出 MP4。导出不代表所有制作项都完成，请同时检查人物、动作、声音、字幕和片尾。

> 如果你选择了「后期配音＋音效」，最终成片必须真的有音频。只有配音稿或字幕文件，不等于声音已经完成。

### 3. 项目数据保存在哪里

- 你的项目文件、画布、素材、会话和时间轴保存在**你选择的工作目录**中。
- 不要删除这些目录，也不要把其中的个人素材或 API Key 发给别人。
- 开发环境的配置默认在仓库的 `data/` 中，正式安装后保存在应用安装目录旁的数据目录中。

---

## 四、核心能力

### AI Agent 创作

主 Agent 基于 [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) 构建
（本仓库对 Agent 循环和安全边界打了补丁）。

- **会话管理** — 每次创作是一个独立会话，绑定画布，可恢复、可接管、可停止；
- **工具装配** — 按启用的插件动态装配工具集，单个工具损坏只降级该工具；
- **子 Agent 委派** — 主 Agent 可创建子 Agent 并行处理子任务，共享同一工作区；
- **记忆与上下文** — 选择性注入项目上下文、画布状态与素材清单，超出上限自动裁剪。

### 画布

画布支持依赖图溯源的**血缘面板**：每个产出的图片/视频都能回溯到上游提示词与模型参数。

### 多轨时间轴

- 视频 / 音频 / 字幕三轨，支持多轨叠加；
- 拖拽、裁剪、分割、移动、变速、音量与转场设置；
- 时间轴数据模型独立于画布（`@easyvideogen/node-shared/timeline`），可序列化、可迁移、可校验；
- 导出走服务端 FFmpeg 任务队列，支持进度查询、取消、失败重试与产出比例冲突检测。

---

## 五、平台支持

| 平台 | 架构 | 状态 | 运行时 |
| --- | --- | --- | --- |
| Windows | x64 | ✅ 已验证 | Electrobun 2.0.1 + Bun 1.4.4 |
| macOS | arm64 | ✅ 已验证 | Electrobun 2.0.1 + Bun 1.4.4 |
| macOS | x64（Intel） | ✅ 已验证 | Electrobun 1.18.1（独立兼容构建）+ Bun 1.4.4 |

---

## 六、插件体系

### 内置工具清单

| 工具 | 用途 |
| --- | --- |
| `canvas` | 画布读写、节点增删改、连线、视口与自动整理 |
| `mediaGeneration` | 调用已配置的媒体模型生成图片 / 视频 |
| `storyboard` | 写入结构化分镜，写入前校验场景、角色、道具引用 |
| `ffmpeg` | 为 Agent 提供 `ffmpeg` / `ffprobe` |
| `browser` | 操作本机 Chrome / Edge 并在工作区实时观看 |
| `webSearch` | 联网搜索（DuckDuckGo / DeepSeek / Tavily） |
| `webFetch` | 读取指定网页正文 |
| `workspace` | 工作区文件读写与远程图片下载 |
| `assetOperator` | 全局素材库查询、读取、导入与归档 |
| `skillOperator` | 技能查询、读取、新建与修改 |
| `askUser` | 向用户展示提问卡片并收集回答 |
| `sandbox` | 在隔离内存文件系统中执行 Bash / JS / Python |

> ⚠️ **插件不是沙箱。** 工具与扩展在服务端以完整进程权限运行，节点插件在浏览器中执行；
> 请只安装可信来源的插件。
> 内置的 `assetOperator` 与 `skillOperator` 可以写入全局素材库与全局技能目录，作用范围不限于当前工作区。

### 扩展方式

```bash
# 从模板创建新扩展
bun run create:ext

# 构建全部插件并同步到 data/ 供开发环境加载
bun run dev:plugins
```

扩展模板与生成逻辑见 `packages/extScaffold/create.ts`。

---

## 七、快速开始

### 环境要求

- [Bun](https://bun.sh) **1.4.4**（以 `package.json` 中的 `packageManager` 为准）
- Windows x64 或 macOS x64 / ARM64
- macOS 桌面开发与构建需要 Xcode Command Line Tools
- 需要实际生成时，准备对应模型供应商的 API Key

### 启动开发环境

```bash
bun install
bun run dev
```

打开 `http://localhost:5173`，业务服务端监听 `3000`。

> `bun run dev` 会先执行 `dev:plugins`（构建工具、节点与扩展并同步到 `data/`），再并行启动 Web 与 Server；**不会**启动桌面窗口。

### 常用命令

| 命令 | 用途 |
| --- | --- |
| `bun run dev` | 同时启动 Web 与 Server |
| `bun run dev:web` | 只启动 Vite |
| `bun run dev:server` | 先构建插件，再启动业务 Server |
| `bun run dev:plugins` | 构建节点、工具、扩展并同步到 `data/` |
| `bun run dev:desktop` | 启动桌面应用（需先完成平台准备） |
| `bun run typecheck` | 全工作区类型检查 |
| `bun run build` | 构建工具、节点、扩展、Web、Server |
| `bun run stop` | 停止开发服务 |

---

## 八、致谢

[Toonflow-app](https://github.com/HBAI-Ltd/Toonflow-app) 
[dramaclaw](https://github.com/dramaclaw/dramaclaw) ·
[huobao-drama](https://github.com/chatfire-AI/huobao-drama) ·
[LocalMiniDrama](https://github.com/xuanyustudio/LocalMiniDrama) ·
[AIYOU](https://github.com/yubowen123/AIYOU_open-ai-video-drama-generator) ·[artcraft](https://github.com/ildrm/artcraft)





---

<p align="center">
  <sub>如果这个项目对你有帮助，欢迎 Star ⭐</sub>
</p>