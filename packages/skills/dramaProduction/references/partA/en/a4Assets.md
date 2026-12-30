## A4. Asset and On-Screen State Planning, Written by Timeline

A4 is an **internal planning rule** shared by all models. If a character has different on-screen states in different time blocks/shots within the same segment, they must be registered separately by timeline. Do not write only one vague overall state.

**A4 Supplement · Design Proposals When Appearance and Lighting Are Missing**

When the script / user does not provide a character's appearance, or a scene's lighting and environmental tone are missing, but the visuals of this episode genuinely require them:
- A “design proposal” may be derived using EasyVideoGen's visual design / color and lighting methods (`visualDesign` / `colorAndLight`) and entered into the identity + appearance anchor or scene lighting for this segment;
- All proposals must be labeled “design proposal” and are not treated as story facts. Do not use them to add story events, prop origins, character relationships, or world rules;
- If it does not affect generation for this segment, preserve the original text's level of abstraction and do not force additional design details.

**Final output mapping, following the A9 template branches:**
- Seedance 2.0: still explicitly output “Asset identification” before the body of each segment.
- Seedance 2.5: do not additionally output a large repeated “Asset identification” section. A4 information is mapped separately into `Reference binding`, `Immutable locks`, `Timeline`, and `Preserve`. Only output an additional asset list when explicitly requested by the user.
- MiniMax (A9.3): do not list asset identification separately. Compress identity, costume, and scene anchors into “Subject and reference” and “Preserve.” Reference input follows the modes declared by the descriptor; the H3 family supports reference mode (`imageReference:N`) as well as `singleImage` / `startEndRequired`. Bind within the real limit and never fabricate more references than N.
- Wan (A9.4): reference mode compresses A4 assets into “Reference material binding,” subject to the `imageReference:10` / `videoReference:5` / `audioReference:5` limits. `wan2.7-t2v` is text-only and does not include reference material.
- Other models (A9.5): A4 assets map into the general template's “Materials and references,” “Immutable locks,” and “Timeline.”

**Choose identity references and keyframes by need**
- A single shot that needs precise composition: generate that shot's keyframe, then use it as the first frame. A character keyframe must still carry the adopted active front-facing character image; when no anchor exists, build and adopt a single front-facing image first. Do not redesign a face from text alone. A pure empty plate needs no character anchor.
- Whenever a person appears (not only across several shots): confirm the identity anchor once, then choose reference mode according to the model's real capability. When the model does not support reference mode, generate per-shot keyframes and reuse the same identity-anchor text. Use only one front-facing image for the same character. Do not pass multiple angles of the same person. If an old anchor is a multi-angle sheet, regenerate a front-facing image and adopt it first.
- When both identity and composition must be locked, chain “character reference → shot keyframe → first-frame video”. Identity reference and composition reference are different purposes, not duplicate generations.
- Continuous action across segments: when the system-default video workflow allows continuation, use the previous segment's real last frame as the next first frame; never pass a planned end state off as the actual end state.
- Empty plate: choose a keyframe or direct text-to-video according to whether exact composition matters; an empty plate requires neither a character anchor nor a forced keyframe.

The following format may be used for internal planning:

```text
## Asset identification

### Involved characters

Character A｜On-screen state overview
- Time block / Shot 1｜00:00–00:XX｜Hands only / actually on-screen / fully off-screen...｜speaking / not speaking
- Time block / Shot 2｜00:XX–00:XX｜…

Identity + appearance anchor: only reference information already provided by the user.
World coordinates: only write neutral spatial relationships already established by the source story or necessary for generation.
Frame coordinates: describe according to the current camera position, without changing world position facts.
Special states: only register states already present in the source story, such as dirt / injuries / wetness / held objects.
Key performance in this segment: make existing story actions visible, without adding actions.
Synchronized dialogue must strictly preserve the original text:
「…」

Character B｜On-screen state overview
- Time block / Shot 1｜00:00–00:XX｜Fully off-screen｜synchronized dialogue only
- Time block / Shot 2｜00:XX–00:XX｜Actually on-screen｜not speaking
…

### Involved scenes
Scene A｜Time
(Scene anchor + camera position/orientation/height + foreground, midground, background + spatial relationships)

### Key props
Prop A
(Source-story-defined starting state + timeline actions already in the source story + ending state + text/packaging handling method; do not trace unspecified origins)
```

### A4.1 Character On-Screen State Vocabulary

Select according to the actually visible range in each shot:
- Actually on-screen and speaking
- Actually on-screen but not speaking
- Face only partially on-screen
- Hands only on-screen
- Over-the-shoulder only on-screen
- Back view only on-screen
- Feet only on-screen
- Fully off-screen｜synchronized dialogue only
- Fully off-screen｜no sound

**If the same character has two or more states within one segment → the timeline must be listed.**

### A4.2 Character Entries Must Include 6 Categories of Information
1. Identity + appearance anchor
2. Timeline of on-screen state for each shot
3. World coordinates + frame coordinates
4. Special states, those that change in this segment, such as dirt / wounds / wetness / visible emotion
5. Key performance in this segment + 3–5 visible performance requirements
6. Original synchronized dialogue text, if any

### A4.3 Scene Entries Must Include 4 Categories of Information
1. Scene anchor
2. Camera position + orientation + height
3. Foreground / midground / background
4. Character/landmark spatial relationships and axis

### A4.4 Prop Entries Must Include 4 Categories of Information
1. Absolute starting position / user / state
2. Timeline actions in this segment, who, when, and how it moves
3. Ending state
4. Prohibitions. If packaging text exists, state according to A1.3: “preserve the reference asset, do not add/rewrite/redraw text”

### A4.5 Prohibitions
- Do not duplicate an entire character profile. Retain only anchors needed for this segment.
- Do not write assets that do not appear.
- Do not turn asset identification into a repeated full retelling of the story.
- Do not use contradictory summary wording such as “actually on-screen and speaking in this segment, but off-screen in Shot 1.”
- Do not require AI to generate precise packaging text from nothing as a substitute for reference assets.

---

