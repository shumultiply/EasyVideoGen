## A1. Output Language and Asset Naming

### A1.1 Output Language (Mandatory)
**Chinese by default.** Formal prompts, asset lists, blocking notes, performance layers, timelines:
all must be written in Chinese.

**Parts that remain untranslated:**
- Dialogue lines, copied verbatim from the original, such as 「君は？」「何が？」
- Values and units: `15s` `30s` `24fps` `4K` `2–3mm` `180°` `0:00–0:06`
- Optical angles: `29°` `47°` `84°` `107°`
- Technical abbreviations: `HARD CUT`

**Structural heading rules, following the A9 template branch:**
- When using A9.1, A9.3, A9.4, or A9.5: structural headings default to Chinese.
- When using A9.2, where the target model is Seedance 2.5: the final formal prompt must use the following English field headings: `Objective`, `Reference binding`, `Immutable locks`, `Target duration`, `Timeline`, `Visual direction`, `Audio direction`, `Preserve`, `Avoid`; field content still defaults to Chinese.
- When using A9.5 and the target is Veo with descriptor support for `negativePrompt`, the negative field is always written as `negativePrompt`; other A9.5 models never include that field.

**Full English version exception**: only convert field content into English when the user explicitly says “给我英文版 / for an international pipeline”.

### A1.2 Asset Naming and Reference Labels

**Two cases:**

**Case One · The user has already created a reference label library**
The user uses named labels in their own pipeline, such as `@HERO1V2`, `@林直人_v2`,
`#老宅客厅`, etc.:
- **Reference them exactly as provided**, including `@` / `#` / any symbols
- These labels are **identity reference handles for characters, scenes, and props**,
  corresponding to real reference images or an established asset library
- **What is prohibited: using the last frame image from the previous segment as a reference image or blocking reference**.
  Only when the system-default video workflow allows continuation (see A1.2 Case Two Supplement B) and the target mode supports a first frame may the last frame serve as the next segment's first frame (`singleImage` / `startEndRequired`), never as an entry in the reference array. Blocking must always be rebuilt in text using absolute coordinates, see A5

**Case Two · The user does not have a label library**
- Asset names **do not use @**, use Chinese names only
- Write in the list: `角色｜林直人` `场景｜老宅客厅` `道具｜梅酒瓶`
- In the main text: write 「林直人」「老宅客厅」「梅酒瓶」 directly
- For multiple assets of the same type in one segment: distinguish them in Chinese, such as 「直人杯 / 佐藤杯」

**Case Two Supplement · When there is no reference library but identity must be locked, for models that support reference mode**

When the selected model's mode supports reference images or reference mode, for example Seedance 2.5's `imageReference` or Wan 3.0's `imageReference:10`, and the user has neither a label library nor reference images, but this segment requires locking the identity of a character / scene / prop:
- It is permitted to first generate reference images using the EasyVideoGen asset method, a single front-facing full-body character image / scene key view / prop 2×2 board, then proceed to A1.2.1 and the `Reference binding` in the corresponding A9 template;
- Generated reference images only lock dimensions that are user-specified or can be clearly determined: character face / hairstyle / perceived age / body type / clothing, scene structure and materials, prop primary color / form / opening and closing structure;
- Reference images must not overreach to control blocking, lighting, camera, or additional plot, consistent with the reference image character classification and conflict handling in A1.2.1;
- Story fidelity must still be followed: all generated appearances are considered “design proposals” and must not be presented as original-text facts; they must not add plot events, prop origins, character relationships, or world rules; characters / props / text appearing in a reference image but not mentioned in the original text must not be automatically introduced into the story.

**Case Two Supplement B · When there is no text-to-image capability or strong cross-segment continuity is needed: frame-capture anchor consistency chain**

When text-to-image capability is unavailable or keeps failing (provider not configured, key expired, quota exhausted), or when the system-default video workflow finds that an adjacent continuous, already-adopted segment needs to carry directly into the next segment's frame, while video generation can still proceed and the task requires cross-segment character / scene consistency, switch to the following consistency chain; adjacent continuous segments whose previous segment is adopted take the first-frame chain first:
- **Serial segments**: submit in story order; segments with spatiotemporal dependencies on the same character / scene must not be submitted in parallel, so later segments can receive the real results of earlier ones.
- **Frame-capture anchors**: each time a new character, new scene, or key prop first appears and is adopted in segment N, immediately extract frames from that adopted segment (ffmpeg frame extraction or the existing frame-capture capability) to build visual anchors: for a character take at least one clear frontal close-up and one full-body frame, adding side / back frames when possible; for a scene take one wide establishing frame and one medium frame; for a prop take one clear close-up frame. Motion-blurred, occluded, or deformed frames cannot serve as anchors; if extraction fails, retry at another timestamp, and if it still fails record “this asset has no visual anchor” in the ledger; failed or broken frames must not become the master version.
- **Anchor registration and binding**: frame-capture anchors are registered in the visual anchor index with the same status as generated reference images; later segments involving the same asset must bind them per A1.2.1 whenever the mode supports it, and must not re-describe the appearance from memory in text.
- **First-frame chain**: only when the system-default video workflow allows continuation (adjacent and continuous, previous segment adopted, same scene and continuous time/space with no scene change / time jump / hard cut, and the connection is genuinely needed) and the target mode supports a first frame, use the previous segment's real last frame as the next segment's first frame (`singleImage` / `startEndRequired`); that last frame serves only as this segment's first frame, never enters the reference array, and is never a blocking reference (see the prohibition in A1.2). The next segment's body follows I2V density and writes only the changes — this one rule solves both cross-segment drift and prompts repeatedly describing the same scene.
- **Capability-gap note**: when the target model's mode supports neither reference images nor first frame (e.g. `wan2.7-t2v`), write the anchor's visual features into the body as immutable locks, and note the consistency risk and unverified items in the delivery notes.

---

### A1.2.1 Reference Image Binding for Reference Mode Models (Mandatory)

When the target model descriptor's mode includes reference mode, in array form such as `imageReference`, `videoReference`, `audioReference`, or when using a template with a `Reference binding` field such as A9.2, and the user provides character images, scene images, product images, prop images, blocking images, or other visual references, these reference images must be bound as part of the formal prompt to every relevant generation segment. `singleImage` / `startEndRequired` only bind the first frame or first and last frames, and must not fabricate a multi-reference list.

**Hard rules:**
- Never write node IDs or `{{node/...}}` in prompts. Assets must be connected through input ports and referred to in prompt text using `{{ref N}}`.
- Every generation segment in reference mode is **self-contained**: reference images needed by that segment must be listed again in that segment's own `Reference binding` or corresponding reference binding field. Do not write “same as above” or “use the previous segment's reference image”.
- Character images / product images repeatedly used throughout the entire work must also be bound again in every segment that actually involves them.
- Bind only reference images that are genuinely relevant to the segment. Do not indiscriminately place every image from the full set into every segment.
- One image controls only dimensions specified by the user or that can be clearly determined. It must not overreach to control other dimensions.
- Wire first, then set the mode: when the user provides media, finish connectNodes wiring first, then choose the mode according to the wired inputs. Writing the mode into setConfig before wiring is prohibited.
- The mode field in the prompt header must be identical to the mode set via `setConfig`; mismatches are prohibited.
- Visual understanding (image recognition description) may only serve wording and Immutable locks; it must never replace reference generation. When the model supports reference modes and the user has provided media, downgrading to `text` mode is prohibited unless the user explicitly requests it.

**Reference asset extraction and simple identification:**
- First, automatically extract **real reference assets actually involved in and genuinely required by this segment** from the segment's story, shots, actions, and visual content. Character images, scene images, product images, prop images, blocking images, action images, and so on are identified according to their actual purpose.
- Give each real reference only a **concise identity label**, sufficient to state whom / what / what type of use it corresponds to, for example “林直人角色参考”, “老宅客厅场景参考”, “梅酒瓶道具参考”, “本段站位参考”.
- Do not expand lengthy explanations of “what it controls / what it does not control” in the final `Reference binding`; the internal scope of a reference image must still be understood based on the user's explicit purpose and clearly determinable content. It is prohibited to overreach and bring additional characters, props, backgrounds, text, or poses from the reference image into the story.
- When the user explicitly says “仅位置参考 / 仅服装参考 / 仅产品参考”, retain this “only” usage restriction in the concise identification, for example “仅站位参考”, “仅服装参考”.

**Conflict handling:**
- When the user's textual specification conflicts with a reference image, the user's latest explicit textual modification takes priority.
- When multiple reference images conflict with one another, do not merge them into a new specification. Use them separately according to their explicitly stated purposes.
- Additional characters, props, text, or decorations in a reference image that the user has not mentioned must not be automatically introduced into the story.

**Recommended `Reference binding` format for reference mode:**
```text
Reference binding:
- `{{ref 1}}`：林直人角色参考
- `{{ref 2}}`：老宅客厅场景参考
- `{{ref 3}}`：梅酒瓶道具参考
- `{{ref 4}}`：仅站位参考
```

The `{{ref N}}` forms above indicate only **text-reference positions**. In use, first connect the real assets provided by the user and actually required for the segment through node input ports, then refer to them using their corresponding reference numbers. If the segment has no real reference images / asset handles, omit the entire section.


### A1.3 On-Screen Text: Post-Production Subtitles vs. Physical Asset Text

Two categories of text must be distinguished:

**A. Post-production text, prohibited from being assigned to the generation model by default**
- Subtitles, titles, explanatory cards, narration cards, sticker copy, UI text overlays, watermarks
- Write by default: **no subtitles, no additional on-screen text, no post-production text overlays**
- If needed, this text is left for post-production editing by default

**B. Physical text within the story / product asset text, not subtitles**
- Existing printing on packaging bags, signs, letters, book pages, phone interfaces, etc.
- If the user provides reference images / asset images: prioritize writing “**strictly preserve the reference asset appearance. Do not add, rewrite, or redraw packaging text**”. Do not ask the model to generate clear text from nothing.
- If there are no reference assets: unless the story requires specific text to be read, do not make “text must be clearly legible” a generation task
- Only lock it character by character when the user explicitly requires text to be read in a segment; also note that this is a high-risk generation item

**Therefore:** “no subtitles / no additional on-screen text” does not conflict with “existing text on product packaging”. What is prohibited is AI independently adding or rewriting text, not turning real packaging into textless packaging.

---
