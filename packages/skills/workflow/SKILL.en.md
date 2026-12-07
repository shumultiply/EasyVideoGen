---
name: workflow
description: Generic video production workflow. Owns scope confirmation, asset preparation, generation, adoption, timeline, and export orchestration. Add dramaProduction for narrative content, productProduction for ads, production for character/scene/prop/style assets, and canvas for pure canvas work.
metadata:
  version: "2.0.0"
  displayName: Generic Video Workflow
  author: EasyVideoGen
---

# Generic Video Workflow

This skill only moves a requested video from scope to a real finished file. Content rules are not repeated here: story conflict, performance, dialogue, and narrative storyboarding live in dramaProduction; product selling points, references, authorization, and advertising expression live in productProduction; character, scene, prop, and style asset templates live in production. Model capabilities, interface protocols, reference slots, duration, and audio support come from real tools and vendor adapters.

## When to use

- The user asks for a complete video, short film, ad, story film, or a finished cut from existing material.
- The user continues an existing production, adds segments, re-adopts a result, or exports.
- For a single standalone image, standalone audio, pure timeline editing, or pure canvas cleanup, do not force this workflow; use the corresponding tool or canvas directly.

## Main flow

1. **Confirm scope**: confirm the deliverable, purpose, aspect ratio, duration or duration range, language, sound requirements, and existing material. Ask only what cannot be inferred and would change the result; keep what the user already specified. Use askUser when a decision is needed.
2. **Prepare assets**: inventory existing scripts, text, characters, scenes, props, styles, and references, and reuse them first. Read the production skill when character sheets, scene plates, prop sheets, or style presets are needed; build a character master and let the user adopt it before keyframes. Asset preparation is not generation authorization.
3. **Decide real units**: decide the generation unit before writing shots. The same scene, continuous time and space, and the same group of characters should normally be one continuous segment; split only for a real scene change, time jump, location change, or rebuilt viewpoint. A strict total duration constrains the finished film only; do not cut actions or remove reactions and tails to hit a number. Drama conflict and performance are judged by dramaProduction, product selling points and appearance by productProduction; a generic asset video does not need invented drama.
4. **Resolve the real model**: resolve providerId, modelId, and mode in this order: the user's latest explicit choice > the target node's valid configuration > saved media preference > the only real capability match. Do not hard-code model parameters in this skill. After the model is resolved, read the model's adapter.skill when present as writing guidance; the prompt dialect and request protocol are decided by code adapters and vendor plugins, so picking the wrong skill cannot change the final adapter. Before generation, check reference count, aspect ratio, size, duration, first/last frame, audio, and mode with listMediaModels.
5. **Prepare the content contract**: use a normal prompt for generic images/videos; organize drama or product shots with the corresponding content skill. When formal ShotIR/ImagePlan or A9 is needed, submit the contract as the real tool requires and compile the body with the tool; the final prompt is shown in full in the generation confirmation card, and billing starts only after the user explicitly approves it. Never hand-write A9 or use a boolean field or node tool to fake confirmation. Generic assets do not require ShotIR/A9/character sheets.
6. **Generate and adopt**: before generation, present a reviewable plan: objects and quantity, real model, specs, full prompt, actual references, and execution count. Consume compute only after explicit authorization; adding quantity or a possible paid retry needs renewed confirmation. Generation blocks to a real terminal state; after it returns a path, actually read or sample it. Distinguish generated, spot-checked, and user-adopted.
7. **Timeline**: insert adopted clips in story or product order, preserving real source duration and references. Never silently skip missing assets, required audio, or subtitles; fix them or obtain explicit user approval.
8. **Export**: exportTimeline must submit an explicit delivery contract: shots is the confirmed shot list (empty array allowed), sound fully declares native/post/none plus voiceover, SFX, and music media paths, and subtitles must be an explicit boolean. Validate exactly once against the final export plan, counting only the visual shotIds, mixed audio, and rendered text that actually enter the output; skipped, disabled, muted, or user-authorized removed content does not count. Missing shots, post media absent from the final mix, requested subtitles without real rendered text, or subtitles=true combined with allowTextUnavailable abort the export. sound.mode=none requires a plan without audio and explicit silence, then verifies the finished file has no audio stream; sound.mode=post verifies that voiceover, SFX, and music each enter the final mix, while sound.mode=native requires an audible native audio input and rejects any audible post audio input. An omitted contract must not be exported from the Agent; the manual legacy project export keeps its compatible entry. Structural validation is not visual acceptance; check frames for people, action, subtitles, and product after export.

## Stage reading

Even when the user enters through an explicit `/skill:workflow`, a narrative task still adds dramaProduction and a product ad still adds productProduction; the legacy entry must not lose content capability.

| Stage | Read |
| --- | --- |
| Script, assets, storyboard methods | Add dramaProduction; use production for asset templates |
| Product selling points and references | Add productProduction |
| Canvas placement and node wiring | This skill's [Canvas Execution](references/canvasExecution.md) |
| Convert production into nodes | This skill's [Video Production](references/videoProduction.md) |
| Segmentation, duration, dialogue capacity | This skill's [Segment Plan](references/segmentPlan.md), [Shot Timing](references/shotTiming.md) |
| Delivery ledger and continuation | This skill's [State and Delivery](references/stateAndDelivery.md) |

Locate cross-skill rules through the actual `location` returned by available_skills; do not guess paths under this directory. Read only the references needed for the current stage, not everything at once.

## Delivery boundaries

- Keep generated, spot-checked, user-adopted, and finished separate. Without frame evidence, write "not verified"; code validation or a successful export is not human acceptance.
- Register only real exported paths as the finished film; concatenated previews, temporary files, and prose descriptions are not finished films.
- Record the real model, specs, references, prompt, and authorization scope; after a user revision, do not judge the new version against old requirements.
- When canvas, timeline, credentials, or export capability is missing, name the concrete limitation; do not fake a result or open a hidden second flow.
