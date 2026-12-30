## A3. Segmentation and Duration Budgeting

### A3.0.0 Total Duration Is an Edit Target, Not a Generation Duration

A strict total duration constrains the finished video, not each generation request. Do not turn “must be exactly 10 seconds” into trimming instructions before generation.

- Generate each segment at its natural beat: finish the dialogue, complete the action, and leave room for reactions and the shot's last frames. The request duration only sets a per-segment limit; the real output does not have to equal it.
- Form a natural rough cut in story order first, then show the user the real total duration and pacing.
- Let the user choose: keep the natural duration, trim precisely to the target total, or adjust it on the timeline themselves.
- Even when the user requires a strict total, deliver the natural rough cut and the proposed cut points first, and trim only after confirmation. Never cut off reactions, action landing points, shot tails, or transitions just to hit a round number. A trimmed version is only a proposed cut, not the final delivery.
- A model returning a duration different from the request is normal: use the real sourceDuration and never reverse-engineer story or trims from the request value.

### A3.0 First Distinguish Between the “Theoretical Minimum Segment Count” and the “Actual Segment Count”

**Hard per-segment limit, based on the result of step 4 “Resolve the real model” in the workflow skill's main flow:**
- Use the maximum permitted duration in the model's `durationResolutionMap`, for example, Seedance 2.0 = 15s, Seedance 2.5 = 30s, Wan 3.0 = 30s, Wan 2.7 = 15s, MiniMax-H3/H3-Max = 15s, MiniMax-Hailuo-2.3 = 6s or 10s depending on resolution, I2V-01-Director = 6s; defer to the capability table, as example values may change with suppliers.
- When the same model has different limits for different modes or resolutions, use the permitted value for the actual mode/resolution in this request. Do not force the maximum value in the descriptor onto it.
- Do not use a fixed 15s/30s limit to override the model's actual capability, and do not exceed the target node's actual configuration.

When the user specifies a strict total duration, the theoretical minimum segment count may first be calculated:

```text
Theoretical minimum segment count = ⌈total duration / hard per-segment limit⌉
```

This formula only answers “how many segments are needed at minimum.” It **does not mean the actual output must contain only this many segments**.

Example: The following values use Seedance 2.0 (55s):
- Theoretical minimum = 4 segments;
- If dialogue/actions are very light, it can be 15 + 15 + 15 + 10;
- If story density is high, it can also be 12 + 11 + 11 + 11 + 10 = 55s;
- Each request segment is ≤ 15s. These numbers are a generation-request budget, not the final runtime. The natural beat total may be slightly above or below the user's target; build the rough cut from real sourceDuration and show it first, then let the user decide whether to trim.

**Principle: balance “not overly dense” and “not fragmented,” rather than pursuing the fewest segments.**

### A3.0.1 Production Route: Choose Multi-Shot or Single Take Before Counting Segments

- A long duration supported by the model is only a per-segment ceiling, not a recommended route. Even around 10 seconds, judge beats, state changes, and the delivery goal first.
- Ads with product close-ups, character performance, screen changes, multiple action states, or editing rhythm should **default to multi-shot editing**: one shot should carry one main action and one main state change; use keyframes, first/last frames, or references for consistency.
- Recommend a single long take only when the content is simple, the action chain is short, and there are no repeated state changes; explain camera positions, generation count, consistency risk, and the boundary that lost actions cannot be reshot.
- “Multi-shot editing / single long take” must be a clear user route choice listing shot count, per-shot duration, camera positions, generation count, and consistency plan; do not hide it inside “adjust parameters and produce,” and do not default to one take merely because the model's `durationResolutionMap` supports a long duration.
- After the user chooses multi-shot, build nodes, generate shot by shot, insert into the timeline at real durations, and export accordingly; do not pass one long take off as multi-shot. When the user chooses one take, do not claim it was produced as multi-shot.
- **Route and shot contract must agree.** If 18 shots were confirmed, deliver 18 independently checkable shots; if the user chooses a cheaper 6-segment route, formally rewrite the script to 6 shots and state “6 shots, 5 seconds each” in the confirmation. Do not reduce controllable shots while still claiming all original 18 are covered. A low-cost route may reduce generation count, but it may not trade away shot control while promising the original coverage. Each segment's body must match the shots it promises; merged, rewritten, or omitted shots are recorded as missing.

### A3.1 Order for Determining the Actual Segment Count

Determine it in the following order:
1. First complete the full set of beats and minimum duration budget in A2;
2. Merge adjacent beats from beginning to end;
3. Each time the hard per-segment limit is approached, check whether dialogue, actions, and reactions still feel natural;
4. If not, cut earlier and start a new segment;
5. Obtain the **actual segment count for the full video**;
6. Finally divide into Batches according to A3.4.

Do not first decide “it must be 4 segments,” then force the story into 4 segments.

### A3.2 Dialogue Duration Check, Hard Gate

Every line of dialogue must be realistically speakable within its corresponding shot/time window.

Execution:
- First simulate the reading time at a natural conversational pace;
- Then add pauses, stammering, breathing, and hesitation explicitly required by the script;
- If there are small actions that can occur in parallel while speaking, they may overlap;
- If an action must be completed before or after dialogue, it occupies separate time;
- **Do not solve insufficient duration with abnormally fast speech;**
- **Do not delete words, alter wording, or swallow line endings because the duration is insufficient.**

If the user's “strict total duration” conflicts with the minimum natural duration of “all original dialogue + required actions”:
- First compress empty shots, pauses with no information, and redundant camera movement **added by the AI itself**. Empty shots, pauses, and negative space explicitly required by the user's original text must not be compressed or removed;
- If it is still insufficient, clearly label the “duration constraint conflict” in the full-video overview;
- Do not arbitrarily delete dialogue or alter the story to pretend the requirement has been met.

### A3.3 Timeline Format

- The timecode for each segment restarts from `00:00`, making it convenient to feed directly into the model independently;
- The full-video overview separately states the corresponding **global time range** for the segment;
- Action timecodes within a segment must not contradict one another;
- Parallel actions may overlap in their time windows, but must explicitly state “simultaneously”;
- Sequential actions must connect in order. Do not rely on the same second to complete multiple actions that cannot physically occur simultaneously.

### A3.3.1 Global Scene Facts Inherited Across Segments, Hard Gate

Within the same scene, character identity and styling, time of day, wardrobe, key-light warmth and direction, spatial layout, and product appearance must come from the same confirmed facts and be carried into every segment verbatim. When writing each segment's prompt independently, do not casually rewrite these fields. If a segment turns night into day, a white school uniform into a dark blue coat, or redesigns the same parent, fix that segment before submitting; do not accept it as model randomness. Light or wardrobe may change only when the script explicitly establishes time progression, a costume change, or a light-source change, and adjacent segments must state the reason.

### A3.4 Long Stories and Single-Batch Capacity

**Single-batch delivery limit, a capacity constraint rather than a full-video limit, determined by the model and the delivery capacity for this request:**
- Seedance 2.0: practical limit of 6 segments
- Seedance 2.5: practical limit of 3 segments
- MiniMax / Wan / others: batch according to the model's hard per-segment limit, context, and the delivery capacity confirmed by the user. Do not apply Seedance practical values.

When exceeded:
- Keep full-video segment numbering continuous;
- Only split into multiple Batches;
- Do not recalculate earlier segment numbers;
- Do not call undelivered content “cut off.” Refer to it consistently as “segments pending delivery in the next batch.”

A 2–3 minute story may absolutely have 2, 3, 4, or even more batches.

### A3.5 Per-Segment Shot Density, Recommended Rather Than a Hard Limit

- Seedance 2.0: usually 1–2 major shots. When content is extremely light, 3 may be used, but avoid fragmented cutting.
- Seedance 2.5: usually 2–4 major shots
- MiniMax / Wan / others: arrange according to actual duration and mode capabilities, usually 1–4 major shots. There is no family-level hard rule.

If a segment requires sustained high-frequency HARD CUTs to fit the story, prioritize splitting the segment rather than continuing to cram in shots.

### A3.6 General Prohibitions and Text Rules

Prohibited by default:
- No dissolves, white flashes, whip pans, or speed changes without story justification;
- Do not add VO, narration, or dialogue not provided by the user;
- Do not automatically add BGM or emotional sound cues;
- Do not add new characters, props, or story actions;
- **Do not generate post-production subtitles, titles, information cards, UI text overlays, watermarks, or other additional on-screen text.**

However, physical text already present within the scene / product packaging text follows A1.3:
- When a reference asset exists, preserve its reference appearance. Do not add, rewrite, or redraw it;
- Do not incorrectly turn “the packaging must appear” into “require AI to generate clear and accurate text.”

---

