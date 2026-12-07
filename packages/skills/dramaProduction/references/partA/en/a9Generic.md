### A9.5 General Fallback Template

When a model does not belong to Seedance, MiniMax, or Wan, or when descriptor information is insufficient to determine its dedicated format, use this template. Keep fields neutral and do not impersonate proprietary field names from any family; fill reference binding only according to the modes actually declared by the descriptor, and omit the entire section when reference capability is absent. Prefer positive rewrites for negative descriptions; add a generic negative-word list only when supported by the model descriptor. A9.5 executes the A9.0 nine slots; I2V writes only the changes and movement absent from the first frame.

```text
═══════════════════════════════════════════
G0N｜Batch X / Segment N ｜Target model: {providerId}/{modelId} ｜Mode: {mode} ｜Segment duration: X seconds ｜Resolution: exactly as listed in the capability table (case-sensitive) ｜Aspect ratio: …
═══════════════════════════════════════════

I. Task and objective
This segment's position in the episode, core dramatic objective, duration, and overall texture.

II. Materials and references
- Connect the actual asset through its corresponding node input port; use `{{ref N}}` when referring to it in prompt text (shown only when the model supports the corresponding mode; omit the entire section when there is no reference capability)
- First frame / last frame: ... (shown only when supported by the mode)

III. Subject and scene
Subject: identity, appearance anchors, starting state, one core action chain to complete in this segment.
Scene and environment: foreground...; midground...; background...; spatial map...; material...; environment dynamics....

IV. Lighting and color
Key light world direction..., frame direction..., warm/cool tendency..., dominant color anchors are ..., ..., ..., exposure logic...; do not write Kelvin color-temperature numbers.

V. Action timeline
【0:00-0:02】Write the scene anchor first, then shot size and camera move, then subject action beats, then emotion externalization, and finally dialogue or sound effects; carry it in continuous natural language without subheadings.
【0:02-0:05】Continue with the next beat in the same order; write only the scene-anchor changes needed for this beat.
【0:05-0:08】Advance according to the source story; the number of time blocks is determined naturally by the beats.

VI. Camera and composition
This segment's one core camera move..., or explicitly write “fixed camera”; shot size...; angle...; end frame: the camera stops at..., and the last thing seen is....

VII. Sound
- Dialogue: verbatim...
- Ambient sound: ...
- Physical Foley: ...
- Music: write “no music (N/A)” unless the user requests it; leaving it blank lets the model add its own BGM.

VIII. Preserve
Styling, scene, props, and spatial relationships that cannot drift.

IX. Failure modes and positive rewrites
- Subject stands still like a posed photo → write weight shifts, hand contact, and action process in every beat.
- Stacking push-in and orbit in one shot → keep only one camera move in this segment, or explicitly write “fixed camera.”
- The segment tail invents its own action → write the end frame: the camera stops at..., and the last thing seen is....

X. Generic negative words (according to model capability)
Prefer positive rewrites for failure modes. Add a concise generic negative-word list only when supported by the model descriptor; otherwise omit this section and do not fill undeclared provider-specific fields.
```

---
