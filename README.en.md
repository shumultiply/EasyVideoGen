![EasyVideoGen](./packages/assets/logo.svg)

# EasyVideoGen

**From one-line idea to final cut — under your control**

The agent drives the pipeline — take over on the canvas and timeline whenever it matters.

[![License](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)![Windows](https://img.shields.io/badge/Windows-x64-0078D4.svg)![macOS](https://img.shields.io/badge/macOS-arm64%20%7C%20x64-000000.svg)

[简体中文](./README.md) · [Overview](#overview) · [Capabilities](#capabilities) · [Plugins](#plugin-system) · [Credits](#credits)

---

## Overview

From one-line idea to final cut — under your control.  
The agent drives the pipeline — take over on the canvas and timeline whenever it matters.

It is not a one-click black box. It is an **intervention-friendly creation workbench**:
an AI agent drives the pipeline, while you can inspect, replace, or re-run any single node
on an infinite canvas; fine-tune the edit on a timeline; and check cross-platform traffic in the workbench.

**Design principles:**

- **Local-first** — projects, canvases, assets, sessions, and timelines live in the working directory you choose. Nothing is uploaded to a server.
- **Bring your own model** — no default media provider is bundled. Text / image / video models are all configured by you.
- **No telemetry** — no data reporting is built in.
- **Extensible** — nodes, tools, extensions, skills, and teams: five kinds of plugins, installed and toggled at runtime.

### Final cut pipeline at a glance

```mermaid
flowchart LR
    A["💡 One-line idea"] --> B["🤖 Agent plans"]
    B --> C["📝 Script / storyboard"]
    C --> D["🖼️ Keyframes"]
    D --> E["🎬 Video clips"]
    E --> F["🎞️ Multi-track timeline"]
    F --> G["📦 FFmpeg export"]
    B -.-> H["🎨 Infinite canvas<br/>intervene anytime"]
    D -.-> H
    E -.-> H
    H -.-> F
```

---

## Features

| Capability | Description |
| --- | --- |
| **Conversational AI agent** | The main agent drives the production flow, confirming direction, aspect ratio, models, generation route, and budget through cards |
| **Unattended mode** | The agent runs multiple rounds autonomously with budget thresholds and capability re-checks; blocks export on ratio conflicts instead of deciding for you |
| **Multi-track timeline** | Video / audio / subtitle tracks with drag, trim, split, speed, and transitions, plus live preview |
| **Asset library** | Global asset library separate from workspace assets, with character, scene, and prop archiving across projects |
| **Plugin system** | Five plugin kinds built as single-file artifacts and hot-loaded at runtime |
| **Multi-platform** | Windows / macOS (incl. Intel) |

---

## User Guide

### 1. Install and first launch

1. Install EasyVideoGen for your platform:
   - **Windows**: run `EasyVideoGen-<version>-Setup.exe`
   - **macOS**: open the DMG and drag `EasyVideoGen.app` into Applications
2. Launch the app.
3. Go to **Settings → Model Providers** and configure your own text, image, or video models.

   Different models require different API keys and capabilities; follow the on-screen hints.

> **There is no default provider.** EasyVideoGen bundles no ready-to-use media model.
> You must configure one before your first use.

### 2. Make a video

1. Create a project and choose a save directory. Cancelling the directory picker creates no project and raises no error.
2. Tell the main agent what you want, e.g. "Make me a tight 15-second promo video for a learning device."
3. Pick story direction, aspect ratio, model, generation route, audio, and budget from the cards. Recommendations are fine if you have no special requirements.
4. The agent prepares the script, keyframes, videos, and timeline in order. You only step in for content decisions, costs, or accepting results.
5. Inspect images and videos on the canvas; preview the cut on the timeline and drag, trim, add audio, or add text as needed.
6. Export MP4 once the preview looks right. Export does not mean everything is finished — check characters, motion, audio, subtitles, and the ending.

> If you chose "voice-over + sound effects", the final cut must actually contain audio.
> A voice-over script or subtitle file alone does not mean the audio is done.

### 3. Where your data lives

- Project files, canvases, assets, sessions, and timelines are stored in **the working directory you chose**.
- Do not delete these directories, and do not share your personal assets or API keys with others.
- In development, configuration defaults to the repo's `data/`; after installation it lives in a data directory beside the app installation directory.

---

## Capabilities

### AI agent creation

The main agent is built on [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)
(this repo patches the agent loop and safety boundaries).

- **Sessions** — each creation is an isolated session bound to a canvas; resumable, takeover-able, stoppable.
- **Tool assembly** — tools are assembled dynamically from enabled plugins; one broken tool degrades only itself.
- **Sub-agents** — the main agent can spawn sub-agents in parallel, sharing the same workspace.
- **Memory & context** — selective injection of project context, canvas state, and asset inventory, trimmed when over budget.

### Canvas

The canvas provides a **lineage panel** driven by dependency-graph tracing: every generated image or video
can be traced back to its upstream prompts and model parameters.

### Multi-track timeline

- Video / audio / subtitle tracks with stacking.
- Drag, trim, split, move, speed, volume, and transition settings.
- The timeline model is independent of the canvas (`@easyvideogen/node-shared/timeline`) and is serializable, migratable, and validatable.
- Export runs through a server-side FFmpeg task queue with progress, cancel, retry, and ratio-conflict detection.

---

## Platform support

| Platform | Arch | Status | Runtime |
| --- | --- | --- | --- |
| Windows | x64 | ✅ Verified | Electrobun 2.0.1 + Bun 1.4.4 |
| macOS | arm64 | ✅ Verified | Electrobun 2.0.1 + Bun 1.4.4 |
| macOS | x64 (Intel) | ✅ Verified | Electrobun 1.18.1 (separate compat build) + Bun 1.4.4 |

---

## Plugin system

### Built-in tools

| Tool | Purpose |
| --- | --- |
| `canvas` | Read/write canvas, add/move/rename nodes, connect edges, viewport, auto-arrange |
| `mediaGeneration` | Generate images / videos with configured models |
| `storyboard` | Write structured storyboards, validating scene/character/prop references first |
| `ffmpeg` | Expose `ffmpeg` / `ffprobe` to the agent |
| `browser` | Drive local Chrome / Edge and watch the page live in the workspace |
| `webSearch` | Web search (DuckDuckGo / DeepSeek / Tavily) |
| `webFetch` | Fetch the body of a given URL |
| `workspace` | Read/write workspace files and download remote images |
| `assetOperator` | Query, read, import, and archive global library assets |
| `skillOperator` | Query, read, create, and update skills |
| `askUser` | Show question cards and collect answers |
| `sandbox` | Run Bash / JS / Python in an isolated in-memory filesystem |

> ⚠️ **Plugins are not a sandbox.** Tools and extensions run server-side with full process privileges;
> nodes run in the browser. Only install plugins from sources you trust.
> The built-in `assetOperator` and `skillOperator` can write to the global asset library and global skills
> directory, not just the current workspace.

### Extending

```bash
# Scaffold a new extension
bun run create:ext

# Build all plugins and sync them into data/ for development
bun run dev:plugins
```

Extension templates and generator logic live in `packages/extScaffold/create.ts`.

---

## Quick start

### Requirements

- [Bun](https://bun.sh) **1.4.4** (see `packageManager` in `package.json`)
- Windows x64 or macOS x64 / ARM64
- Xcode Command Line Tools for macOS desktop development and builds
- API keys for your model providers if you want to actually generate

### Start developing

```bash
bun install
bun run dev
```

Open `http://localhost:5173`; the business server listens on `3000`.

> `bun run dev` first runs `dev:plugins`, then starts Web and Server; it does not open the desktop window.

### Common commands

| Command | Purpose |
| --- | --- |
| `bun run dev` | Start Web and Server together |
| `bun run dev:web` | Start Vite only |
| `bun run dev:server` | Build plugins first, then start the business server only |
| `bun run dev:plugins` | Build nodes, tools and extensions and sync into `data/` |
| `bun run dev:desktop` | Launch the desktop app (platform prep required first) |
| `bun run typecheck` | Type-check all workspaces |
| `bun run build` | Build tools, nodes, extensions, Web, and Server |
| `bun run stop` | Stop development services |

---

## Credits

[Toonflow-app](https://github.com/HBAI-Ltd/Toonflow-app)
[dramaclaw](https://github.com/dramaclaw/dramaclaw) ·
[huobao-drama](https://github.com/chatfire-AI/huobao-drama) ·
[LocalMiniDrama](https://github.com/xuanyustudio/LocalMiniDrama) ·
[AIYOU](https://github.com/yubowen123/AIYOU_open-ai-video-drama-generator) ·
[artcraft](https://github.com/ildrm/artcraft)

---

If this project helps you, a ⭐ is appreciated.