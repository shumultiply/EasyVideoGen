### A9.4 Wan (wan3.0-video / wan2.7-t2v)

Templates for the Wan family are selected according to the model's actual mode:

- `wan3.0-video`: text / singleImage / startEndRequired / reference mode (`imageReference:10`, `videoReference:5`, `audioReference:5`); duration 2–30s; resolutions 480P, 720P, 1080P; aspect ratios adaptive, 21:9, 16:9, 4:3, 1:1, 3:4, 9:16.
- `wan2.7-t2v`: text or one audio reference; duration 2–15s; resolutions 720P, 1080P; aspect ratios 16:9, 9:16, 1:1, 4:3, 3:4. Audio goes to `input.audio_url`; image/video references are not accepted. `wan2.7-r2v` is a different protocol and is not merged into t2v.

For `wan3.0-video`, first frame/start-end frames and reference images are mutually exclusive: when a first frame or last frame exists, the reference image array does not participate in generation. Do not write “start-end frames + reference images” in the same segment.

A9.4 executes the A9.0 nine-slot core but keeps Wan's native formula structure and does not apply the A9.2 Objective wrapper. The body follows the official formula order in six lines: **camera move + subject + subject description + movement + background + lighting**; the A9.0 addition of emotion externalization lives inside each “movement” beat, and sound gets its own section. T2V (text mode) writes the full scene, lighting, environment dynamics, and sound; I2V (singleImage / startEndRequired) and reference mode write only the changes and movement absent from the first frame or reference images, without restating existing appearance, costume, lighting, or props.

#### A9.4.1 Wan 3.0 Template (wan3.0-video)

```text
═══════════════════════════════════════════
G0N｜Batch X / Segment N ｜Target model: wan3.0-video ｜Mode: {text | singleImage | startEndRequired | reference mode} ｜Segment duration: Xs ｜Resolution: … ｜Aspect ratio: …
═══════════════════════════════════════════

Objective:
Use 1–2 sentences to state this segment's position in the episode, duration/frame/visual quality, and the core dramatic objective to complete. Do not restate the full timeline.

Reference material binding (only for the mode actually used; omit this entire section in text mode; start-end frames and reference images must not appear together):
- First frame: connect the actual asset through the corresponding node input port (singleImage / startEndRequired); use `{{ref N}}` when referring to it in prompt text.
- Last frame: connect the actual asset through the corresponding node input port (startEndRequired only); use `{{ref N}}` when referring to it in prompt text.
- Reference images (≤10): connect the actual assets through their corresponding node input ports and label them as character / scene / prop / blocking references only; use `{{ref N}}` when referring to them in prompt text.
- Reference videos (≤5): connect the actual assets through their corresponding node input ports and label them as action / camera-move references; use `{{ref N}}` when referring to them in prompt text.
- Reference audio (≤5): connect the actual assets through their corresponding node input ports and label them as sound references; use `{{ref N}}` when referring to them in prompt text.

Immutable locks:
- Character identity / costume / key world positions and left-right relationships / key light direction and warm/cool tendency for continuous scenes / dominant color anchors / key prop states / original dialogue and lip sync.
- For continuous scenes across segments, rewrite the previous segment's ending state as this segment's absolute initial state; do not write “continue from the previous segment.”

Target duration: X seconds

【Formal prompt｜Wan formula: camera move + subject + subject description + movement + background + lighting】

Camera move:
Write only one core camera move for this segment, or explicitly write “fixed camera”; shot size...; angle...; end frame: the camera stops at..., and the last thing seen is....

Subject:
Who or what; identity and appearance anchors; absolute starting state; one core action chain to complete in this segment.

Subject description:
Visible appearance directly relevant to this segment: costume, carry items, hairstyle, recognizable features. Write original text or recognizable features for brands, model numbers, signage, and packaging text; when not needed, write “no subtitles, no extra on-screen text.” Do not write evaluative words such as “atmospheric” or “cinematic.”

Movement:
【0:00-0:02】Scene anchor...; shot size and camera move follow this shot's declaration...; subject action...; emotion externalization...; dialogue or sound effects....
【0:02-0:05】Continue with the next beat in the same order; write only the scene-anchor changes needed for this beat; do not cram multiple beats into one sentence.
【0:05-0:08】Advance according to the source story; the number of time blocks is determined naturally by the beats, typically 1-3 seconds per block.

Background:
Foreground...; midground...; background...; spatial map and screen direction...; material....
Environment dynamics: a standalone sentence describing one or two visible dynamics such as wind, dust, puddles, steam, light patches, or screen flicker.

Lighting:
Key light world direction..., frame direction..., warm/cool tendency..., dominant color anchors are ..., ..., ..., exposure logic...; do not write Kelvin color-temperature numbers.

【Sound】
- Dialogue: verbatim...
- Ambient sound: ...
- Physical Foley: ...
- Music: write only when the user explicitly requests it; when not requested, write “no background music, retain only real synchronized sound and ambient sound.”

Preserve:
Required styling, scene anchors, product structure, key prop states, and spatial relationships.

Failure modes and positive rewrites:
- Subject stands still like a posed photo → write weight shifts, hand contact, and action process in every beat.
- Stacking push-in and orbit in one shot → keep only one camera move in this segment, or explicitly write “fixed camera.”
- The segment tail invents its own action → write the end frame: the camera stops at..., and the last thing seen is....
- Emotion reduced to adjectives → convert to visible action: hands, gaze, shoulders and back, breathing, center of gravity.
```

**Wan emotion externalization positive/negative examples (write into each “movement” beat, without adding performance events):**
- ❌“Character A is very sad” ✅“Character A's clenched fist stops at the table edge, gaze shifts away, shoulders slump, breathing turns shallow.”
- ❌“Character A is very nervous” ✅“Character A's fingertips repeatedly rub the cup rim, knees press together, weight shifts forward and then stops.”

**Wan concrete noun standard:** Write filmable concrete nouns for scenes and props, not evaluative adjectives. ❌“a pretty street” ✅“wet asphalt, a crosswalk, neon reflected in puddles, the curled corner of a poster.”

#### A9.4.2 Wan 2.7 Text-to-Video Template (wan2.7-t2v)

`wan2.7-t2v` has text mode only. Reuse the field structure from A9.4.1 directly and remove the entire “Reference material binding” section. Do not write a first frame, last frame, reference image, reference video, or reference audio. T2V must write all nine slots; scene, lighting, and environment dynamics must be standalone sentences.
