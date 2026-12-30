### A9.3 MiniMax (H3 / H3-Max / Hailuo-2.3 / I2V-01-Director)

MiniMax bodies are routed by adapter version; the family does not share one shell:

- `MiniMax-H3` / `MiniMax-H3-Max`: `minimax.v2`, profile `minimaxH3Base` or `minimaxH3Reference`; H3 4–15s at 768P/2K, H3-Max 5–15s at 480P/768P.
- `MiniMax-Hailuo-2.3`: `minimax.v1`, text / singleImage; 6s supports 768P and 1080P, 10s supports 768P only.
- `I2V-01-Director`: `minimax.v1`, singleImage only; 6s at 720P.

The final body is compiled from adapter.prompt by the shared compiler: submit the same ShotIR directly to `generateVideo` / `generateMediaBatch` and the generation tool compiles it; use `node:compileShotPrompt` when you need a reusable text node, a preview, or a same-source body — both use the same compiler. Do not hand-write vendor protocol. Model capabilities come from `listMediaModels` and the target node; the numbers here are common tiers only.

#### A9.3.1 H3 base mode (text / singleImage / startEndRequired)

Use only the three official fields. Write camera movement as natural language inside the shot, never with V1 brackets:

```text
[For first-frame tasks, start with the official alignment line; omit for T2V]
For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced.

integrated_multimodal_description: [Shot 1] Write style, composition, subject appearance and position, scene and key props, action and reaction, camera movement, speaker (S1) and <d>[Chinese] original dialogue</d>, and synchronized diegetic sound. Later shots use [Shot 2] At 00:03.500, ...

overall_soundscape: 1–4 sentences of ambience, physical action sound, and non-verbal human sound; do not repeat dialogue or diegetic music already above. Use N/A only when the user explicitly asks for complete silence.

non_diegetic_music: 1–3 sentences of music only the audience can hear; use N/A when there is none.
```

- Write camera movement as `The camera pushes in at slow speed...`, not `[Push in]`.
- Keep stable speaker IDs `(S1)`, `(S2)`; dialogue goes only inside `<d>[Language] original text</d>`.
- For I2V, start from the image and describe forward development; for FL2VA, describe the path between first and last frames instead of repeating both static images.
- H3 officially supports `generate_audio` (default `true`); audio output is controlled by the request field. Keep audio on unless the user explicitly asks for silence; sound and dialogue still follow the prompt rules in this section. `watermark` does not belong in the prompt.

#### A9.3.2 H3 full-reference mode (reference array)

Use six sections; labels come only from real reference slots:

```text
subject_definitions:
<Subject 1> is the character from <Picture 1>.
<Picture 2> is the scene reference image.

summary:
[reference generation] One sentence describing the target video, subjects, and reference relationships.

retention_analysis:
<Subject 1> (appears in [Shot 1]): fully_preserved - identity follows the reference image; costume, action, and scene are re-staged for this shot.

detailed_description:
[Shot 1] Write picture, action, camera, sound, dialogue, and where each reference label takes effect in playback order; use (S1) and <d>.

overall_soundscape: ...

non_diegetic_music: ...
```

- `<Subject N>` may only use that character's real `reference_image` slot and must have a stable `subjectId` or a provable active character anchor. First frame, last frame, scene image, product image, video, and audio must not occupy a character slot.
- Non-character images use `<Picture N>`; do not turn every image into a Subject.
- A legacy single character with one image may safely fall back to `<Subject 1>`; mixed images without provable identity require `referenceOrder.subjectId` instead of array-index guessing.
- Keep each speaker on the same `(Sx)` across shots; dialogue inside `<d>` preserves the user's exact words.
- Do not put this project's `Objective`, `Immutable locks`, `Preserve`, or `Avoid` wrappers into an H3 body; H3 uses the official fields above.

#### A9.3.3 MiniMax V1 (Hailuo-2.3 / I2V-01-Director)

- Use only the 15 official bracketed commands: `[Truck left]`, `[Truck right]`, `[Pan left]`, `[Pan right]`, `[Push in]`, `[Pull out]`, `[Pedestal up]`, `[Pedestal down]`, `[Tilt up]`, `[Tilt down]`, `[Zoom in]`, `[Zoom out]`, `[Shake]`, `[Tracking shot]`, `[Static shot]`.
- Up to 3 commands may take effect together inside one bracket; chain sequential movement with `then`.
- `MiniMax-Hailuo-2.3` supports text-to-video and is not forced to use a first frame; `I2V-01-Director` requires a first frame.
- V1 has no reference image array; do not write multi-reference `Reference binding` and do not apply the H3 six-section structure.
- For image-to-video, write only movement and changes after the first frame; do not restate existing appearance, costume, props, or lighting.
- Write sound according to model capability; when V1 has no native audio request field, treat it as post-production reference and do not claim the model generated it.
