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

> Mode rule: in unattended mode, the main Agent completes the same quality gates itself and adopts the recommended option to continue, without waiting for human confirmation; real payment, permission, and irreversible-operation authorization are still enforced by the server. A `delegatedToAgent` answer means the decision was handed back to the main Agent, not that the step was skipped or failed.
>
> Review rule: when the user explicitly asks for review first (for example, "show me the storyboard/plan/image before continuing"), ordinary mode shows the real version and waits for the user's reply before continuing. When the user has not asked to review first, proceed directly within the confirmed scope and authorization; do not impose fixed stage approvals. Real choices, actions beyond existing authorization, and irreversible operations still need confirmation; an ordinary "continue" does not grant new payment authorization.

## When to use

- The user asks for a complete video, short film, ad, story film, or a finished cut from existing material.
- The user continues an existing production, adds segments, re-adopts a result, or exports.
- For a single standalone image, standalone audio, pure timeline editing, or pure canvas cleanup, do not force this workflow; use the corresponding tool or canvas directly.

## Main flow

1. **Confirm scope**: confirm the deliverable, purpose, aspect ratio, duration or duration range, language, sound requirements, and existing material. Ask only what cannot be inferred and would change the result; keep what the user already specified. Use askUser when a decision is needed; when unattended mode is on, proceed with the best recommended option for anything the user left unspecified instead of waiting for confirmation.
2. **Prepare assets**: inventory existing scripts, text, characters, scenes, props, styles, and references, and reuse them first. Read the production skill when a front-facing character image, scene plates, prop sheets, or style presets are needed; build a single front-facing character master, then adopt it within the current authorization and review requirement: wait for confirmation only when the user explicitly asked to review first, otherwise adopt after self-check within the authorized scope. In unattended mode the main Agent self-checks against the same quality gates and adopts the recommended option. Pass only one front-facing image for the same character; do not pass multiple angles of the same person. Asset preparation is not generation authorization.
3. **Decide real units**: decide the generation unit before writing shots. The same scene, continuous time and space, and the same group of characters should normally be one continuous segment; split only for a real scene change, time jump, location change, or rebuilt viewpoint. A strict total duration constrains the finished film only; do not cut actions or remove reactions and tails to hit a number. Drama conflict and performance are judged by dramaProduction, product selling points and appearance by productProduction; a generic asset video does not need invented drama.
4. **Resolve the real model**: resolve providerId, modelId, and mode in this order: the user's latest explicit choice > the target node's valid configuration > saved media preference > the only real capability match. Do not hard-code model parameters in this skill. After the model is resolved, read `adapter.skill` only when it names a skill that actually exists in this run's available_skills; when it is absent or does not exist, write with the matching model-family template in dramaProduction's PART A and do not invent or try to load a nonexistent skill. The prompt dialect and request protocol are decided by code adapters and vendor plugins, so picking the wrong skill cannot change the final adapter. Before generation, check reference count, aspect ratio, size, duration, first/last frame, audio, and mode with listMediaModels.
5. **Prepare the content contract**: use a normal prompt for generic images/videos; organize drama or product shots with the corresponding content skill. When formal ShotIR/ImagePlan or A9 is needed, submit the contract as the real tools require: for narrative or product shots you can submit the same ShotIR directly and let the generation tool compile the final prompt; use `node:compileShotPrompt` when you need a reusable text node, a preview, or a same-source body — both share the same compiler. The final prompt is shown in full in the generation confirmation card: ordinary mode bills only after explicit user approval; in unattended mode the server releases it under the current valid authorization, budget, and hard gates without waiting for human confirmation. Never hand-write A9 or use a boolean field or node tool to fake confirmation. Generic assets do not require ShotIR/A9/front-facing character images.
6. **Generate and adopt**: before generation, present a reviewable plan: objects and quantity, real model, specs, full prompt, actual references, and execution count. In ordinary mode consume compute only after explicit authorization; adding quantity or a possible paid retry needs renewed confirmation. In unattended mode proceed within the user's current valid scope, with the server releasing or blocking under valid authorization, budget, and hard gates; do not wait for human confirmation or expand the scope. A tool may succeed immediately or return pending after waiting (the task is accepted and still running): pending is neither completion nor failure, so do not resubmit or poll the canvas; while a task from this turn is in flight the runtime waits for settlement, registration, and placement, and the task notice delivers the real result back. After a successful return, actually read or sample the result and distinguish generated, spot-checked, adopted, and placed; fix or stop on clear failure or rejection according to the reason, reconcile only the original handle when status is pending verification, and stop advancing after a stop or authorization withdrawal.
7. **Timeline**: insert adopted clips in story or product order, preserving real source duration and references. Never silently skip missing assets, required audio, or subtitles; fix them or obtain explicit user approval (in unattended mode the main Agent fixes them within the current valid requirement and never removes them on its own).
8. **Export**: exportTimeline must submit an explicit delivery contract: shots is the confirmed shot list (empty array allowed), sound fully declares native/post/none plus voiceover, SFX, and music media paths, and subtitles must be an explicit boolean. Validate exactly once against the final export plan, counting only the visual shotIds, mixed audio, and rendered text that actually enter the output; skipped, disabled, muted, or user-authorized removed content does not count. Missing shots, post media absent from the final mix, requested subtitles without real rendered text, or subtitles=true combined with allowTextUnavailable abort the export. sound.mode=none requires a plan without audio and explicit silence, then verifies the finished file has no audio stream; sound.mode=post verifies that voiceover, SFX, and music each enter the final mix, while sound.mode=native requires an audible native audio input and rejects any audible post audio input. An omitted contract must not be exported from the Agent; the manual legacy project export keeps its compatible entry. Structural validation is not visual acceptance; check frames for people, action, subtitles, and product after export.

## Stage reading

Even when the user enters through an explicit `/skill:workflow`, a narrative task still adds dramaProduction and a product ad still adds productProduction; the legacy entry must not lose content capability.

| Stage | Read |
| --- | --- |
| Script, assets, storyboard methods | Add dramaProduction; use production for asset templates |
| Product selling points and references | Add productProduction |
| Canvas placement and node wiring | This skill's [Canvas Execution](references/canvasExecution.md) |
| Convert production into nodes | This skill's [Video Production](references/videoProduction.md) |
| Segmentation, duration, dialogue capacity | The default video workflow in the system prompt; for narrative work, dramaProduction's PART A (a2Beats, a3Segments, and the matching A9 template, located through available_skills) |
| Delivery ledger and continuation | This skill's [State and Delivery](references/stateAndDelivery.md) |

Locate cross-skill rules through the actual `location` returned by available_skills; do not guess paths under this directory. Read only the references needed for the current stage, not everything at once.

## Delivery boundaries

- Keep generated, spot-checked, user-adopted, and finished separate. Without frame evidence, write "not verified"; code validation or a successful export is not human acceptance.
- Register only real exported paths as the finished film; concatenated previews, temporary files, and prose descriptions are not finished films.
- Record the real model, specs, references, prompt, and authorization scope; after a user revision, do not judge the new version against old requirements.
- When canvas, timeline, credentials, or export capability is missing, name the concrete limitation; do not fake a result or open a hidden second flow.
