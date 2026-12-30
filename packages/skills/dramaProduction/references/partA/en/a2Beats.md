## A2. Full Beat Analysis and Sequence Preservation, Do Not Filter Out Story Content

### A2.0 Story Conflict Gate (Before Beat Analysis)

Dialogue volume is not story. If a scene only contains selling lines such as “that is so cheap”, “listen to this sound”, or “it wrote it for me”, it is still a feature demo, not a scene with dramatic conflict. Answer four questions before A2:

1. **What does the protagonist want** — a concrete, immediate goal in this scene that can be obstructed, not “introduce the product”.
2. **Who or what blocks it** — an opponent, doubt, rule, misunderstanding, or personal hesitation that creates real pressure.
3. **Why the first attempt does not fully succeed** — a mistake, cost, unexpected reaction, or new problem; not a clean success on the first try.
4. **Which choice causes the turn** — the character chooses and bears the consequence, changing the relationship or situation.

If any answer is missing, point out the gap and offer the smallest rewrite suggestion, then get user confirmation before A2 beats and the later ShotIR. Do not fake conflict by adding dialogue, speeding up pacing, or changing shots.

**Direct only, do not invent script.** This gate detects gaps and asks the user; it must not add new conflicts, relationships, or events that the user has not confirmed into the beat ledger.

The goal of A2 is not to “select a few key points”, but to break the original story into **complete, continuous, timed narrative beats**. The five categories of key beats are only labels and must not become criteria for deletion.

### A2.1 Atomic Beats: Preserve Everything and Build a “Source Story Ledger”

First split atomic beats according to the original sequence. Common types include:

| Atomic Beat | Definition | Example |
|---|---|---|
| **Dialogue** | One complete sentence or group of consecutive sentences actually spoken by a character | Question, answer, interruption, addition |
| **Action** | An action that changes the state of position / object / body | Pick up, put down, stand up, walk to the door |
| **Reaction** | Feedback caused by the previous event, but not necessarily speech | Stop holding the cup, step back, look at wrist, silence |
| **Information** | A new fact gained by the audience / character | See an object, recognize a product, discover a wound |
| **Transition / pause** | A spatial, temporal, or emotional transition explicitly required by the user's original text | Establishing shot, ambient sound, pause, scene transition |

**All atomic beats must be recorded.** Ordinary actions that are not a “climax / turning point” must not disappear for that reason.

Internally assign every source beat an ID, `E01 / E02 / E03 ...`, and record at minimum:
- Who performs / says the original-text event;
- What the action or dialogue is;
- What the target object / prop is;
- The original sequence relative to the preceding and following events;
- Whether the user explicitly provided facts such as time, position, quantity, left or right hand, prop origin, etc.

Every sentence in subsequent Timelines that **changes story state** must map back to an `E##`. Content allowed without an `E##` is limited to: cinematography, composition, visible lighting results, physical details / Foley directly corresponding to an existing action, and execution descriptions that do not change story facts.

**If a sentence changes a character, prop, position, quantity, relationship, information, or causality, but cannot find a corresponding source beat → it is considered AI-added story content and must be deleted.**

### A2.2 Five Key Labels: Mark Importance Only, Do Not Change Sequence

Add extra labels to atomic beats:
- **Turning point**: a reversal in relationship / power / information
- **Emotional peak**: the strongest emotional leakage in this segment / scene
- **Information increment point**: new information changes understanding
- **Decision point**: a character makes a choice and bears the consequences
- **Silence point**: effective pause after buildup

**Hard rules:**
- Labels may overlap. One beat may belong to multiple categories at the same time.
- Beats without any key label must still be preserved.
- **Strictly prohibit “ordering the story by emotional curve”.** The emotional curve may only be marked in the original story's chronological order: low → pressure → peak → release. It is an analysis chart, not a re-editing instruction.

### A2.3 Create a Time Budget for Each Beat First

Estimate the minimum natural duration for every atomic beat:

`Minimum beat duration = natural dialogue duration + required pauses + time for actions/reactions that must be completed sequentially`

Notes:
- Naturally simultaneous “speaking + minor action” may overlap in timing;
- Causal actions that must occur one after another must be added together;
- Long dialogue must not be handled crudely as “a long sentence fixed at 3–3.5s”; estimate natural reading time based on actual text length, pauses, and delivery;
- When uncertain, leave approximately 10%–20% breathing room rather than forcing it in through abnormally fast speech;
- Key pauses, reactions, turns, and movement must not be fully consumed by dialogue.

### A2.4 Beat → Shot → Generation Segment

Merge only beats that are **adjacent in time**. Do not splice story content across intervening events. **Merging segments only changes the delivery format. It does not change the content, performer, object, sequence, or quantity of any `E##`. One source beat may be presented across multiple shots, but must not be rewritten as another event.**

One segment may contain multiple beats, but “1–4 beats” is only an empirical reference, not a hard limit. Whether to continue merging is determined by the following conditions:
1. The total duration after merging is ≤ the model's per-segment limit;
2. All dialogue can be completed at a natural speaking speed;
3. Key causal actions have complete processes;
4. Necessary reactions and breathing room can still be retained;
5. It does not become so overcrowded that forced shot changes occur every 1–2 seconds;
6. The segment ending can form a clear state that can be restated in the next segment.

Start a new segment proactively if any of the following occurs, even if more can theoretically fit:
- Dialogue is already close to the time-budget limit;
- The same segment requires too many competing actions / reactions;
- Emotion or objective has a clear phase transition;
- The scene / time changes;
- Continuing to merge would damage independent generatability between segments;
- Abnormal speech speed, instantaneous actions, or omitted reactions would be required to fit it in.

### A2.5 Batch Method for Long Stories

**Complete planning for all segments first, then deliver in batches.**

For example, a 180s episode, with segment count calculated only according to the model's per-segment limit resolved in step 4 “Resolve the real model” of the workflow skill's main flow:
- If the model's per-segment limit is 15s, the theoretical minimum is 12 segments. The actual count may become 13, 14, 15... segments because of dialogue density;
- If the model's per-segment limit is 30s, the theoretical minimum is 6 segments. The actual count is still determined by dialogue and action density;
- First fix the full segment IDs as G01, G02, G03...;
- Then deliver according to single-batch capacity: Batch 1 = G01–G0X, Batch 2 = G0X–G0Y, increasing sequentially. The number of segments in a batch is determined by target model capabilities and this delivery's capacity; Seedance 2.0 has an empirical maximum of 6 segments, Seedance 2.5 has 3 segments, and other families do not use these two values.

**Batch boundaries affect only how many segments are output at one time. They do not change the full-work sequence, segment IDs, or continuity.**

### A2.6 Fallback

A2.6 relaxes only the number of key points, not the A2.0 conflict gate. A narrative short must pass the four questions first. Once they hold, do not force a climax or five categories of key points when the story has none; continue in the original order using “one fully executable action / dialogue / reaction unit” as a beat. If any of the four questions is missing, you may not continue on the grounds that “the source has no obvious turn”; ask the user to confirm a minimal rewrite first. Brand visual films and KOC pieces are judged by their own type, not by the narrative-short four questions.

---

