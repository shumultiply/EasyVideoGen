## A9. Segment Prompt Templates, Routed by Model

A9 defines only the **final delivery shell** and does not alter any execution logic in A2–A8. The template is determined by the actual model resolved in A0.2, not by a static default value.

**Template selection table:**

| family | Applicable models, subject to descriptor | mode / key capabilities | Template |
|---|---|---|---|
| Seedance 2.0 | `doubao-seedance-2-0-260128` | text / singleImage / startEndRequired / imageReference:9、videoReference:3、audioReference:3; duration 4–15s; resolution exactly as listed in the capability table (case-sensitive) | A9.1 |
| Seedance 2.5 | `doubao-seedance-2-5-260628` | text / singleImage / startEndRequired / imageReference:30、videoReference:10、audioReference:10; duration 4–30s; resolution exactly as listed in the capability table (case-sensitive) | A9.2 |
| MiniMax | `MiniMax-H3`、`MiniMax-H3-Max`、`MiniMax-Hailuo-2.3`、`I2V-01-Director` | V2: text / singleImage / startEndRequired / imageReference:9, videoReference:3, audioReference:3 (frames and reference media are mutually exclusive; mixed references total ≤12); V1: singleImage. For duration and resolution, see the respective `durationResolutionMap`; do not apply Seedance's 15s/30s limits | A9.3 |
| Wan | `wan3.0-video`、`wan2.7-t2v` | `wan3.0-video`: text / singleImage / startEndRequired / imageReference:10、videoReference:5、audioReference:5, 2–30s; `wan2.7-t2v`: text only, 2–15s | A9.4 |
| Other | Video models outside the above families | Select according to the descriptor's actual mode, reference limits, duration/resolution; use the general structure when no dedicated template exists | A9.5 |

**Selection order:** First determine `providerId/modelId` according to A0.2, then enter the corresponding subsection by family; within the same family, select the variant according to the actual `mode`. Duration, resolution, ratio, and reference count must use only values allowed by the descriptor. Numbers in template examples must not override actual capabilities. Resolution examples use “exactly as listed in the capability table (case-sensitive)”; preserve the capitalization of the actual value.

### A9.0 Shared Mandatory Slots and Density Levels

A9.1, A9.2, A9.3, A9.4, and A9.5 share the same slot core; model differences live only in their own subsections. Every generation segment must answer the following nine items, or it counts as unfinished:

| Slot | Required content | Unacceptable wording |
|---|---|---|
| Subject | Who or what, identity and appearance anchors, starting state, one core action chain to complete in this segment | Abstract states such as “the character is very sad” |
| Scene and environment | What is in foreground, midground, and background; material; spatial map and screen direction; environment dynamics; on-scene crowd only when the script, user setting, or an explicit design proposal calls for it | “A beautiful street,” “an atmospheric room” |
| Spatial and positional relations | Screen left/right, front/back occlusion, relative distance between subjects; exit/entry direction; contact with scene fixtures | Only “inside the room” or “the two stand together” |
| Lighting and color | Key light world direction and frame direction; warm/cool tendency; 3-5 dominant color anchors; exposure logic | Kelvin color-temperature numbers; only “cinematic lighting” |
| Wardrobe and micro-expression | Recognizable fabric and cut, accessory placement, carried items; 0-2 observable micro-expression points from reactions already in the source story (brow, mouth corner, breathing, gaze landing, fingers), each with its trigger; zero is legal and never increased just for a close shot or a checklist | Listing irrelevant full-body accessories; writing “a complex expression” |
| Action | Beats split by time range; each beat has one executable primary action plus contact and physical feedback | Cramming seven or eight things into one sentence |
| Camera movement | One core camera move for this segment, or an explicit “fixed camera”; shot size, angle, and end frame | Stacking push-in, orbit, and fast pan in one shot; only “camera movement” |
| Emotion externalization | Visible actions the emotion maps to: hands, gaze, shoulders and back, breathing, center of gravity | “Sad,” “nervous,” “angry” |
| Sound | Dialogue verbatim, ambient sound, physical Foley; no BGM by default | Only “there is ambient sound” |

The `environment`, `lighting`, `action`, `spaceRelation`, `appearance`, and `microExpression` fields in the storyboard data map to scene environment, lighting and color, action, spatial relations, and wardrobe and micro-expression; `ambientMotion` folds into the scene environment's environment dynamics, and `endingFrame` folds into the camera move's end frame. Existing values go into the corresponding slot first; fill missing items from this table, and do not invent a second scene description.

**Density levels:**
- T2V (text mode): write all nine slots. Scene, lighting, and environment dynamics must be standalone sentences and must not be folded into action sentences.
- I2V (singleImage / startEndRequired): write only the changes and movement absent from the first frame. Do not restate the scene, costume, lighting, or prop appearance already present in the first frame; write only “from this first frame, how the subject moves, how the camera travels, how the environment changes, and how the frame ends.” Restating details already in the image makes the model focus back on the static frame and actually reduces motion amplitude.
- Reference mode (imageReference and so on): reference images carry identity, scene, and prop appearance; the body carries movement, timing, and sound. Do not use text to re-describe appearance already locked by reference images.

**Concrete noun standard:** Write filmable concrete nouns for scenes and props, not evaluative adjectives. ❌“a beautiful street” ✅“wet asphalt, a crosswalk, neon reflected in puddles, the curled corner of a poster by the roadside.” For T2V, try to give at least 3 concrete nouns unique to that scene per segment; for I2V, do not re-describe existing scenes, only the changed parts.

**Shot executability contract, shared by every family:**
- Treat the first frame as the established state at `t=0`. The first action must be compatible with visible pose, character/prop positions, and contact relationships; never describe actions that led into the first frame.
- Actions progress forward in time with one clear action chain per beat. When useful, write 2–3 continuous actions in the same direction rather than inventing back-and-forth oscillation to fake motion. Include contact, weight, inertia, and follow-through only when relevant to the current action.
- Preserve real-world scale and relative proportions of characters and props, and leave room for the declared camera move to change framing. Use only environments, materials, props, and lights already present in the source story, first frame, or approved assets.
- Give camera moves a direction, relative speed, and final framing. Close-ups prioritize skin, fabric, hands, and contact details; wide shots prioritize spatial layers, occlusion, and movement relationships. Do not stuff the same detail words into every shot size.

**On-screen text and logos:** When a sign, door plate, packaging text, model number, or brand mark must appear in frame, explicitly write “the frame needs to show...” and give the original text, model number, or recognizable feature; when not needed, write “no subtitles, no extra on-screen text.” Write literal sign or packaging text in the text layer, and write brand marks, model numbers, and shape features in the visual layer, keeping the two layers separate. Do not use negative sentences such as “do not show brands,” which push the model toward over-avoidance, and do not hand post-production subtitles to the generation model.

**Camera and action hard rules:**
- One camera move per shot: declare only one camera movement per shot, or explicitly write “fixed camera.” Stacking push-in, orbit, fast pan, zoom, or other movements in one shot is prohibited.
- One core action per shot: each shot carries only one clearly legible primary action chain. When the source story has multiple actions, assign them to adjacent shots or adjacent beats according to existing `E##` boundaries without deleting events.
- Write the end frame: at the end of every shot, state where the camera stops and what is last seen, preventing the model from adding its own action at the segment tail.
- For each time block, prefer the order of scene anchor, shot size and camera movement, subject action, emotion externalization, and dialogue or sound effects, but include only information the current beat actually needs. Do not mechanically fill all five categories; details necessary for comprehension, motion, continuity, or visual quality must remain.

**Environment dynamics writing:** Keep it a standalone sentence; do not merge it into character action.
- Implied: write visible traces left by motion, such as “the curtain is lifted at one corner by the wind, dust floats in the light shaft, the puddle surface is still rippling slightly, the screen edge flickers faintly.”
- Descriptive: write an ongoing environmental change, such as “the neon tube flickers intermittently, light patches move slowly across the wet wall, distant steam curls upward.”
- Prefer implied for a single frame; video may use descriptive, but write only one or two items happening simultaneously with the current beat, not a whole weather report.

**Realism density (anti-wax-figure, anti-over-smoothing):** “Fake at a glance” usually comes not from too few adjectives but from missing micro-motion and physical feedback. Self-check every segment against the following:
- Micro-motion layer: living characters get at least one of breathing rise-and-fall, blinking, gaze micro-movement, weight shift, or finger micro-motion; hair strands, clothing hems, and carried items sway with motion, wind, or inertia; never write characters as smooth wax figures.
- Physical feedback: contact must have reaction — pressing, rebound, friction, splashes, kicked-up dust, displacement or deformation; walking has weight drop and foot-ground contact; carried objects have weight and swing.
- Material light response: the key light must leave direction-consistent highlights, shadows, or reflections on skin, fabric, metal, glass, and wet surfaces; each segment needs at least one material-response sentence, not just the light source's name.
- Crowd layer: when the script, user setting, or an explicit design proposal requires on-scene crowd, write who is present, occupation or age group, palette, action type, and 2-3 specific details; choose 1-3 crowd-flow directions and relationships to the subject (passing through, occlusion, looking back, giving way, gathering, collision) from the story. Write crowd as types plus detail, not per person, and do not dismiss it with “passers-by” or “the crowd.” A public place alone does not force invented people.
- Camera breathing: unless explicitly stating “locked camera / stabilizer”, allow slight handheld sway or natural deceleration at the shot's end; do not write mechanically constant-speed motion across a whole segment.
- Boundary: the micro-motion layer only writes “how existing actions look”; it adds no new story actions or performance events (same boundary as emotion externalization). For I2V and reference mode, only write changes from the first frame/reference; existing crowd flow, environment dynamics, and subject reactions in the source story are changes and must be written, while static appearance remains carried by the first frame/reference.

**Cross-segment inheritance and de-duplication:**
- Scene constants are written once: a scene's spatial map, light-source base tone, and material base tone are written in full only in that scene's first T2V segment, or carried by a scene reference image / first frame; later segments of the same scene, when a first-frame chain or scene reference is available, write only “inherited anchor + this segment's changes”.
- When pure T2V cannot chain a first frame: one compressed inheritance sentence is allowed (spatial relation and light-source base tone, one sentence each), but it must be written as this segment's own initial-state description; copying the whole previous scene paragraph verbatim is forbidden, as are pointer-style phrases like “same as above / continues the previous segment”; if the same descriptive sentence (excluding asset identifiers and immutable locks) appears verbatim in two segments, judge it a format failure and rewrite.
- Each segment's body is rewritten around this segment's beats; initial states that affect continuity are written item by item instead of restating the whole previous segment.

**Emotion externalization positive/negative examples:**
- ❌“He is very sad” ✅“His clenched fist stops at the table edge, his gaze shifts away, his shoulders slump, his breathing turns shallow.”
- ❌“She is very nervous” ✅“Her fingertips repeatedly rub the cup rim, her knees press together, her weight shifts forward and then stops.”
- Write only reactions already present in the source story as visible actions; do not add new performance events.

**Negative-word handling:** Prefer rewriting failure modes as positive requirements. Add a generic negative-word list only when supported by the model descriptor; do not use undeclared provider-specific fields. Fixed camera is a capability supported by all nine vendors; the correct wording is “this shot explicitly uses a fixed camera” or “this shot keeps only one camera move,” not “do not move the camera.”

**Delivery integration:** A9 produces the ShotIR and review points, not the `prompt` parameter of `generateVideo` and not a hand-written body. Call the text node's `node:compileShotPrompt` with the same ShotIR submitted for this generation; it stores `sourceVersion=2`, `shotPlanHash`, `promptHash`, mode/model, `adapter.prompt/revision`, the first-frame condition, and the subject reference-image slot signature, and adds the `<!-- easyvideogen:final-prompt -->` marker. Compilation is not user confirmation; connect the node to the target videoGenerationNode's `in` input port using a flow edge, and the final prompt (including this request's reference binding and subject slots) is shown in full in the generation confirmation card. Billing starts only after the user explicitly approves that card. With `targetNodeId`, a same-source node whose shotPlanHash matches the current ShotIR and whose mode/provider/model, first-frame condition, adapter, and subject slots all match this submission is the final prompt source; an edited body or changed slots/model is stale and must be recompiled. Exactly one same-source node may feed a target node; multiple same-source or marked candidates fail explicitly. A single same-source node plus ordinary text uses only the same-source node. `upstreamText` controls reading only: auto uses a matching same-source body when present and otherwise compiles from ShotIR; always requires a same-source body and returns UPSTREAM_PROMPT_STALE otherwise; never skips reading and compiles directly. Duplicate edges are deduplicated by node and body. ShotIR must stay same-source with the A9 body for camera, hand occupancy, and prop holders; the submission entry validates them together. Never use a node tool or boolean flag to self-approve the prompt. If no text node exists, create one and compile the body with `node:compileShotPrompt` first, then verify providerId/modelId/mode/duration/resolution/ratio against the node's actual configuration. See canvas execution（见 workflow 技能的 references/canvasExecution.md，按 available_skills 定位）.

If A9 wording conflicts with the execution rules in A2–A8 or A11–A12, the execution rules take precedence.

