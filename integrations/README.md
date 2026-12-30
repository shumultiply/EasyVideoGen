# 第三方能力整合（integrations）

本目录只放**许可证允许修改与再分发**的第三方组件，以及可直接连接的外部 MCP 预设。`integrations/` 只存在于源码 checkout，**不进入桌面安装包**；技能与预设也不会自动安装进 Agent。许可证不允许（AGPL/GPL/商业/自定义）、权属不清或未核实的仓库只在 `thirdParty/catalog.json` 登记，不复制代码。

## 目录

```
integrations/
├─ thirdParty/
│  ├─ catalog.json      # 全部调研仓库的许可证与处置结论（vendored/ported/preset/reference-only/...）
│  └─ NOTICE.md         # 已 vendored 组件、上游 commit、修改说明与许可全文位置
├─ vendor/              # 实际 vendored 的第三方源码（保留上游 LICENSE）
│  ├─ fcp-mcp-server/   # MIT：FCPXML MCP 服务端
│  ├─ ffmpeg-skill/     # MIT：Agent Skill + 41 个 FFmpeg 脚本 + 契约派生 MCP
│  └─ vibeVideoAgent/   # MIT：需求账本/离线 probe/DeliverySpec MCP 参考
├─ skills/              # 仅 vendored 的技能文档（不自动安装进 Agent）
│  ├─ hyperframes/      # Apache-2.0：动效/字幕/seam 技能
│  └─ yap/              # Apache-2.0：口播/verify-video 技能
├─ providers/           # 可选媒体供应商样例，不自动安装
│  ├─ wukongImage.ts    # wukong.support Seedream 生图
│  └─ wukongVideo.ts    # wukong.support Seedance 视频
└─ mcp/
   ├─ presets.json      # 可导入的 MCP 预设（含本地 vendored 与外部 uvx 服务）
   └─ printPresets.ts   # 展开为当前机器可导入的 mcpServers JSON
```

## 使用

```sh
# 1) 查看某个预设展开后的 MCP 配置（绝对路径已替换；需要工作区的预设必须传 --workspace）
bun integrations/mcp/printPresets.ts fcpMcpServer --workspace /path/to/workspace

# 2) 输出全部预设，粘贴/导入到「MCP 设置」的导入框
bun integrations/mcp/printPresets.ts

# 3) 本地 vendored 的 Python MCP（fcp / ffmpeg-skill）先装依赖
python3 -m venv .venv && . .venv/bin/activate
pip install -r integrations/vendor/fcp-mcp-server/requirements.txt
```

`presets.json` 中需要外部依赖的预设默认 `enabled=false`，装好并确认后手动启用。VibeVideoAgent 需要 `GEMINI_API_KEY`（在 MCP 设置页填写，不要写进 presets.json）；其余离线工具不需要模型 Key。这些外部 MCP 进程运行在应用沙箱之外：ffmpeg-skill 可读写工作区绝对路径，fcp 可调用 osascript/ElevenLabs/fal/Gemini，VibeVideoAgent 会把帧/音频发给 Gemini；不需要时请保持关闭。

`integrations/providers/` 里的 `wukongImage.ts`、`wukongVideo.ts` 是可选媒体供应商样例，不会随应用自动安装，也不会预填 API Key。需要时在「设置 → 模型供应商」添加自定义供应商，粘贴对应 `.ts` 内容并填写该平台提供的 Key。

## 更新上游

- vendored 组件不手工改上游文件；需要适配时在本仓库另写适配层或在 `NOTICE.md` 记录修改。
- 更新时按 `NOTICE.md` 的 commit 拉取对应版本，重新复制并更新 commit/许可说明；不要直接覆盖整个仓库。
- 没进 `vendor/` 的仓库（OpenMotion、kinocut、ffmpeg-mcp-studio 等）只在 `catalog.json` 中有结论；需要时以 preset 方式接入，避免把大体积/异构运行时塞进主仓库。

## 为什么不是“所有仓库都整包复制”

- **许可**：Concat/OpenChatCut/OpenMontage 是 AGPL；Remotion 是自定义许可；Kdenlive/Shotcut/MLT 是 GPL/LGPL；商业软件无源码授权。复制会改变本项目的分发义务。
- **可运行性**：OpenMotion 仓库约 1GB、kinocut 38MB、HyperFrames 约 0.5GB；整包放入会让仓库和构建不可控。
- **权属/真实性**：Soloom 仓库 404、OpenMontage 增长异常、Beatoven 0★ alpha；先不引入。
- **重复实现**：kinocut/VibeVideoAgent/auto-editor/PySceneDetect 的核心机制已在 `apps/server` 与 ffmpeg 插件中用自有代码实现（见 catalog 的 `ported`），无需复制 Python 源码。

## 与主仓库能力的对应

| 第三方能力 | 本仓库落点 |
|---|---|
| FCPXML/审阅门/撤销 journal | vendored `fcp-mcp-server`（可选 MCP）；FCPXML 原生导出仍待做 |
| FFmpeg 41 工具/契约派生 MCP | vendored `ffmpeg-skill`（可选 MCP）；内置 ffmpeg 插件已有 silence/scene/loudness |
| 需求账本/离线 probe/DeliverySpec | vendored `vibeVideoAgent`（参考）；服务端已有全解码、重复帧、静音、响度 |
| 动效/字幕/seam 设计 | vendored HyperFrames skills（参考）；内置字幕/导出已落地 |
| 口播/verify-video | vendored Yap skills（参考） |
| OTIO | 自研 `packages/nodeShared/src/timeline/otio.ts` + HTTP/Agent 导出 |
