# 第三方组件声明

本目录下的 vendored 代码保留上游 LICENSE，并可随本仓库修改与分发。以下组件来自第三方仓库；本仓库只做了目录裁剪（未改上游逻辑），修改处另行标注。

## vendored

| 组件 | 上游 | 版本/commit | 许可 | 本仓库路径 |
|---|---|---|---|---|
| fcp-mcp-server | https://github.com/DareDev256/fcp-mcp-server | e610d3caba307992c2ab2d6e2bb48a27ac65fb26 | MIT | `integrations/vendor/fcp-mcp-server/` |
| ffmpeg-skill | https://github.com/kajisho5/ffmpeg-skill | b94e605d6ed5deb0d89113c92dad1248013f6793 | MIT | `integrations/vendor/ffmpeg-skill/` |
| VibeVideoAgent | https://github.com/Kling-Keye/VibeVideoAgent | 06574d276dd7517276e7047565c32b221b7eb194 | MIT | `integrations/vendor/vibeVideoAgent/` |
| HyperFrames Agent Skills | https://github.com/heygen-com/hyperframes | 5b1986f10a520dec786fe71c4100292a23337f5d | Apache-2.0 | `integrations/skills/hyperframes/` |
| Yap Studio Skills | https://github.com/cathrynlavery/yap-studio | 7c26bbd17a1840b44c0c06df1f6ae862e8b6fbf8 | Apache-2.0 | `integrations/skills/yap/` |

- 每个目录内均附上游 `LICENSE`；Apache-2.0 组件另附上游 `NOTICE`（Yap）。
- `fcp-mcp-server` 裁剪掉 `docs/`、`demo/`、`tests/`，保留服务端运行所需 `server.py`、`tools/`、`fcpxml/`、依赖声明与许可。
- `ffmpeg-skill` 裁剪掉站点/演示/评测素材，保留 `SKILL.md`、`references/`、`scripts/`、`mcp/`、`templates/`、依赖声明与许可。
- `vibeVideoAgent` 保留 `src/`、`pyproject.toml`、README、许可；未改源码。
- HyperFrames/Yap 仅复制技能 Markdown 与许可，不包含运行时；它们作为设计与流程参考，不自动安装进 Agent。
- HyperFrames `changelog-video/assets` 下的 mp4/mp3 是上游 Git LFS 指针、fonts 是第三方商业字体（TT Norms/ABC Solar），均未随本仓库分发，已移除；需要示例素材时从上游获取并自行确认字体授权。

## ported（未复制上游代码）

kinocut（Apache-2.0）、VibeVideoAgent（MIT）、auto-editor（Unlicense）、PySceneDetect（BSD-3-Clause）、OpenTimelineIO（Apache-2.0）、FableCut（MIT）、WeftCut（MIT）的部分机制已在本仓库用自有代码重写；具体见 `integrations/thirdParty/catalog.json` 的 `ported` 条目。

## 未引入

Concat、OpenChatCut、OpenMontage（AGPL-3.0）；Remotion（自定义许可）；Kdenlive/Shotcut（GPL）、MLT（LGPL）应作为外部进程/动态链接评估；商业软件与未核实仓库不复制。详见 catalog。
