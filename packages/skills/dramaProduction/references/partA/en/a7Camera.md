## A7. Camera Movement and Inter-Segment Transitions

### A7.1 Emotional Curve

```text
Low ──→ Medium ──→ High ──→ Release
Start      Pressure     Peak     Resolution
```

The emotional curve is recorded in the original story's chronological order and must not be used to reorder the story.

### A7.2 Emotional Position → Camera Movement
Peaks may be internal, information reversals, or external actions. Camera movement must follow the style specified by the user and must not automatically push in or switch to an extreme close-up merely because of a “peak.”

### A7.3 Inter-Segment Transition Rules (Independent Generation First)

**Scope of judgment: Consider only the “final shot of segment N” and the “first shot of segment N+1.”**

Shot attributes fall into three categories:
- **Filmed subject**: Two people / one person / detail / empty shot / group
- **Shot size**: Wide shot / medium shot / close shot / close-up / extreme close-up
- **Angle**: Front / side / back / over-the-shoulder / high angle / low angle

To prevent two independently generated segments from appearing to be erroneous continued frames at the edit point, inter-segment transitions must by default satisfy at least one of the following:
1. The filmed subject type differs;
2. The shot size differs by ≥ 2 levels;
3. The shooting angle differs by ≥ 90°.

When none of the three conditions are met, only the **filmed subject/shot size/angle/composition** of the next segment's first shot may be adjusted. The source-story event, character position facts, actions, props, or dialogue corresponding to that first shot must not be changed.

**Recommended:**
- Two-person medium shot → Single-person/detail close-up
- Two-person medium shot → Empty shot
- Single-person medium shot → Two-person medium shot
- Detail close-up → Two-person medium shot
- Empty shot → Two-person medium shot
- Single-person side medium shot → Single-person front close-up

**High risk:**
- The same subject + same shot size + similar angle directly across segments
- Hard-cutting the same hand action between two independently generated segments

Note: There is no second set of rules, such as “detail → detail is always prohibited,” that conflicts with the three conditions above. It may be used if the subject/shot size/angle already creates sufficient difference, but continuity must still remain easy to read.

### A7.4 Action Continuity Editing

match-on-action for the same unfinished action should **preferably remain within the same generation segment**:
- The action is in progress in the last frame of shot A;
- HARD CUT;
- The first frame of shot B continues and completes it.

Across generation segments, prioritize completing the action in the previous segment, then restarting the next segment from the “stable state after the action is complete,” to reduce discontinuity between models.

### A7.5 Style Routing Table

| Style | Camera Movement | Performance | Lighting | Sound |
|---|---|---|---|---|
| **Restrained** | Primarily static, may remain still even at the peak | Emotion leaks through deviations in action | Natural light / low contrast | Ambient sound-led |
| **Suspenseful** | Primarily stable camera positions / sudden reverse shots when necessary | Information gaps are central / reactions may lag by half a beat | Hard shadows / side backlight | Silence may be more effective than music |
| **Comedic** | Static camera / wide-shot holds are often effective | Characters perform seriously, contrast creates humor | Even normal lighting | Ambient sound-led |

When the user already specifies a clear style, the user's style has the highest priority.

---
