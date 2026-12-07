### A9.2 Seedance 2.5 Segment Prompt Template, Objective Review Shell

**`Objective`, `Immutable locks`, `Preserve`, and `Avoid` are project-defined review and versioning wrappers, not Seedance vendor protocol.** The final body is still compiled by adapter.prompt=`seedance25`; this template only constrains the project review structure.

The project uses the Objective architecture for Seedance 2.5 review. **Do not repeat a full A4 asset identifier set before every segment.** A4 information must already be compressed into `Reference binding`, `Immutable locks`, `Timeline`, `Visual direction`, and `Preserve`. A9.2 executes the A9.0 nine-slot core: T2V writes the full scene, lighting, environment dynamics, and sound; I2V writes only the changes absent from the first frame and does not restate details already in the first frame.

#### A9.2.0 Final Format Hard Gate, Mandatory

When the target model is **Seedance 2.5**, final delivery may use only the field structure in this A9.2 section. Apart from segment header information, the only allowed top-level fields are:
- `Objective`
- `Reference binding`, only when real reference assets exist; omit the entire section when no real references exist
- `Immutable locks`
- `Target duration`
- `Timeline`
- `Visual direction`
- `Audio direction`
- `Preserve`
- `Avoid`

**It is prohibited to directly use any intermediate planning draft, template for another model, or shell outside A9.2 as the final 2.5 delivery.** Apart from segment header information and the whitelist fields above, the final 2.5 body must not contain any other top-level fields, numbered storyboard sections, or additional analysis blocks. Inside `Visual direction`, four slot lines for scene, lighting, camera, and material are allowed, but they are only lines within the field and do not add top-level fields.

The final 2.5 `Timeline` must use `【0:00-0:XX】` time blocks + continuous natural language as specified in A9.2.1. If shot changes are necessary, they may only be embedded in the natural language of the corresponding time block. Do not establish a separate shot numbering system as the primary structure.

If internal drafts or upstream inputs use another structure, they must be treated only as **source material**, not as the final template: first parse them according to A0–A8/A11, then reorganize them into the A9.2 whitelist fields before delivery. As long as the final body contains a top-level structure outside the whitelist, it is considered a format failure, **must not be delivered, and must be directly rewritten into A9.2 in the current turn**.

```text
═══════════════════════════════════════════
G0N｜Batch X / Segment N ｜Target model: Seedance 2.5 ｜Segment duration: Xs ｜Global time: MM:SS–MM:SS
═══════════════════════════════════════════

Objective:
Use 1–2 sentences to state this segment's position in the episode, duration/frame/overall texture, who the subject is, in what scene, and what core action must be completed. Do not restate the full Timeline.

Reference binding:
- Automatically read and analyze this segment's story, shots, actions, and visual content. Extract the real reference assets actually involved in and required by this segment, including character images, scene images, product images, prop images, blocking images, and so on.
- Give the extracted assets simple identifiers that state only the corresponding object or purpose, for example: “male lead character reference,” “inn scene reference,” “product packaging reference,” “red cord prop reference.”
- Connect every real reference asset provided by the user and actually required in this segment through its corresponding node input port; use the corresponding `{{ref N}}` when referring to it in prompt text.
- Even if the same reference asset was used in the previous segment, it must be extracted and listed again whenever it is still involved in this segment. Expressions such as “same as above” or “use the previous segment's reference” are prohibited.
- Extract only assets actually involved in this segment. Do not mechanically add assets absent from this segment's story or visuals.
- There is no need to explain in detail what each reference image “controls / does not control.” Only provide concise and explicit asset identity labels.
- If this segment has no real reference images or asset handles, omit the entire section.
- It is strictly prohibited to fabricate node identifiers, asset IDs, reference tags, or nonexistent reference material based on the story.

Immutable locks:
- Include only immutable conditions that directly affect generation stability: character identity/clothing, key world positions and left-right relationships, key light direction and warm/cool tendency for continuous scenes, dominant color anchors, key prop states, product structure, original dialogue and lip sync, necessary off-screen locks, and so on.
- Do not copy the entire story again.
- For continuous scenes across segments, rewrite the ending state of the previous segment as this segment's absolute initial state. Do not write “continue from the previous segment.”

Target duration: X seconds

Timeline:
【0:00-0:02】Write the scene anchor first, then shot size and camera move, then subject action beats, then emotion externalization, and finally dialogue or sound effects; carry it in continuous natural language without subheadings. Do not cram multiple beats into one sentence.

【0:02-0:05】Continue with the next beat in the same order; write only the scene-anchor changes needed for this beat, without mechanically repeating the previous beat.

【0:05-0:08】Continue as the story requires; the number of time blocks is determined naturally by the beats.

Visual direction:
Use one compact natural paragraph or optional slot lines, covering only visual requirements that genuinely affect this segment. Scene/environment (foreground, midground, background, spatial map, materials, environmental motion), lighting/color (key-light direction, temperature tendency, dominant colors, exposure), camera/composition (movement, shot size, angle, end frame), and material/physics are selected as needed. Materials, dominant colors, and environmental motion remain valuable slots, but no segment is required to fill all four mechanically.

Audio direction:
- Dialogue: verbatim...
- Ambient sound: ...
- Physical Foley: ...
- Music: write music only when the user explicitly requests it; when not requested, write “no background music, retain only real synchronized sound and ambient sound.”

Preserve:
Use one line or one short natural paragraph to list the character styling, scene anchors, product structure, key prop states, spatial relationships, or action logic that must be preserved.

Avoid:
List only the real failure modes of this segment, each written as “failure mode → positive rewrite,” without generalized negative words or vendor-unsupported negative syntax.
- Subject stands still like a posed photo → write weight shifts, hand contact, and action process in every beat.
- Stacking push-in and orbit in one shot → keep only one camera move in this segment, or explicitly write “fixed camera.”
- The segment tail invents its own action → write the end frame: the camera stops at..., and the last thing seen is....
```

#### A9.2.1 Timeline Writing, Mandatory

`Timeline` uses **time blocks + continuous natural-language visual description**. Each time block is one beat, not the whole story compressed into one paragraph. The example below is a format illustration only, not story content:

```text
Timeline:

【0:00-0:02】
Rainy night outside a convenience store; the reflection of a red sign lies on wet asphalt. Medium shot, fixed camera, slightly above eye level. Character A shifts the plastic bag to the left hand and pushes the glass door open with the right; the hinge gives a short creak. His shoulders tighten and then relax; his gaze does not go to the camera. Dialogue: “I'll be back later.” Rain keeps hitting the awning.

【0:02-0:05】
Cut inside; cold white light stretches Character A's shadow to the shelf edge. The camera slowly trails half a step behind him, tightening to a medium close shot. He leans the wet umbrella by the door; water from the tip pools on the floor tiles. His fingers pause on the handle before letting go, and his exhale is slower than before. The checkout scanner beeps once.

【0:05-0:08】
Cut to the aisle between shelves; foreground is a half box of bottled water, midground is Character A's side profile, background is a TV screen showing static. Fixed camera. He reaches out and straightens a tilted price tag, fingertips brushing its edge. The corners of his mouth do not rise, but his eyes stay on the number. TV static continues; the freezer compressor hums low. The frame ends between him and the price tag.
```

**Execution requirements:**
- Divide time blocks according to the story, natural dialogue, and action duration. Do not force 1–3-second blocks or a fixed block count. Keep one clear action chain per block without fragmenting merely to fill time or cramming multiple beats into one sentence.
- Prefer the order “scene anchor → shot size and camera move → subject action → emotion externalization → dialogue or sound effects,” using continuous natural language and including only what the current beat needs. The five categories are no longer all mandatory, but details required for comprehension, motion, continuity, or visual quality must remain.
- One camera move per shot. When the shot size needs to change, write “cut to...,” treat it as a new shot, and declare a new camera move or an explicit fixed camera for it.
- Keep environment dynamics in a standalone sentence, such as wind, dust, puddles, steam, light patches, or screen flicker; do not fold environment dynamics into character action.
- Write only the blocking, left-right relationship, off-screen state, and continuity that actually affect the current time block. Do not mechanically repeat `Immutable locks`.
- When a character should not appear, briefly write “the female lead remains off-screen, do not automatically add her into the shot.”
- Embed dialogue directly where the corresponding action occurs. Do not repeat it again after the Timeline.
- Include only physical details directly related to the current action, such as liquid movement, fabric contact, wet prop surfaces, object weight, and collision feedback.
- Keep one clear action chain per time block. Do not fill every second merely to make the information seem complete, but do not cram multiple beats into one sentence either.
- **The focus of the description is “what is actually seen in the finished film at this moment,” not re-explaining rules.**
- Every action in the Timeline that changes a character, prop, position, quantity, relationship, or information must come from an `E##` source beat in A2.
- Do not add behavior absent from the source story, such as picking up, opening or closing, drawing out, handing over, standing up, repositioning, turning around, number of uses, or prop consumption, merely to make it “smoother,” “more complete,” or “more causal.”
- If the source story begins directly from an established state, write that state directly. Do not ask how it happened before or add a shot of it happening.
- When the original text uses generic terms such as “parents / guardians / adults / someone,” preserve the same generic term in the Timeline unless the user's latest explicit instruction has specified a particular person.
- For I2V, write only the changes and movement absent from the first frame: start from the first-frame state and write subject action, camera movement, environment change, and end frame, without re-describing scene, costume, lighting, or prop appearance already in the first frame.

#### A9.2.2 Reference binding, 2.5 Hard Rules for Real Reference Assets

- Automatically read this segment's story, shots, actions, and visual content. Extract only real character images, scene images, product images, prop images, blocking images, action images, and other reference assets **actually involved in and required by this segment**.
- Use only real reference assets provided by the user and connected through node input ports; use the corresponding `{{ref N}}` when referring to them in prompt text. Fabricating nonexistent references from the story is prohibited.
- List each real reference on a separate line using the format “**real node / handle: used for …**.” Keep the purpose to one or two words, for example: “male lead identity and costume,” “inn layout and key light,” “product packaging structure.” When a reference is easy to misuse, add one short “not used for …” clause, e.g. “scene image: layout and key light only, do not adopt the people in it.”
- Do not write long “what it controls / does not control” paragraphs, but every reference must carry one purpose statement; listing only the handle is not acceptable. When the user explicitly says “position reference only / clothing reference only / product reference only,” keep that restriction verbatim.
- **Every segment is self-contained**: references used in the preceding segment must be listed again whenever they are still required in this segment. Do not write “same as above” or “use the previous segment's reference.”
- List only assets actually required for this segment. Do not mechanically insert the entire episode reference library into every segment.
- When no real references exist, omit the entire `Reference binding`; do not fabricate `{{Ref}}`, node identifiers, asset IDs, or nonexistent asset names.

#### A9.2.3 Immutable locks

Retain only information that **must not drift**, such as:
- The male lead wears white, the female lead wears red;
- The female lead is on the south side of the table/frame left, and the male lead is on the north side of the table/frame right;
- Blue flip-top product structure;
- A character remains off-screen during a particular time block;
- Original dialogue wording must not change, and words must not be swallowed;
- Key light direction, warm/cool tendency, dominant color anchors, environment state, and prop state in continuous scenes must not reset.

Do not write every action as a lock. Actions that change within the Timeline should remain in the Timeline.

#### A9.2.4 Audio direction

- Dialogue: verbatim, noting speaker and time-block position.
- Ambient sound: write specific sound sources, such as rain on the awning, freezer compressor, distant traffic; do not write “there is ambient sound.”
- Physical Foley: write sounds directly related to the current action, such as hinge creak, plastic bag rustle, umbrella tip dripping.
- When the user explicitly requests BGM or music, write according to the user's request; when not requested, write “no music (N/A)” instead of leaving it blank — leaving it blank lets the model add its own BGM. Retain only real ambient sound, physical Foley, and synchronized dialogue.
- Do not make music the default behavior for 2.5 merely because it appeared in an example.

#### A9.2.5 Preserve / Avoid

`Preserve` and `Avoid` must serve the execution of the current segment:
- `Preserve` includes styling, space, products, props, and action logic that genuinely must not drift;
- `Avoid` includes the real failure modes of the current segment, each immediately followed by a positive rewrite; do not write generalized negative words or vendor-unsupported negative syntax;
- Keep both short. Do not write dozens of generalized tags.
