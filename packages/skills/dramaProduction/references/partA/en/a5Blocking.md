## A5. Blocking: World Coordinates + Frame Coordinates (Two Layers · Self-Contained)

**Core premise: Except for the validated “previous segment's last frame → this segment's first frame” continuation, when generating each segment the model cannot see any visuals from the previous segment and does not rely on the previous segment's last-frame reference; during continuation, the model sees only that one static image of the previous segment's final frame through this segment's `firstFrame`.**

### A5.1 Five Blocks of Information That Every Segment Must Be Self-Contained With

1. **World coordinates · Axis and landmarks**: The character's actual position relative to doors, tables, windows, corridors, and other locations, independent of camera position.
2. **Frame coordinates · Left/right, front/back, and occlusion in the current shot**: Re-declared based on the current camera position.
3. **Light direction · World layer + frame layer**: Inherited only under the same continuous lighting conditions.
4. **Absolute prop positions and states**: Including movement paths within this segment.
5. **End state of this segment**: The next segment must rewrite it as an “absolute initial state,” rather than saying “continues from the previous segment.”

### A5.2 State Chain for Continuous Scenes

Within the same location and continuous time:

`Previous segment end state → Rewrite as the next segment's absolute initial state → Actions in this segment → End state of this segment`

Inherited content includes:
- The character's actual world position and body orientation
- Prop positions, holders, quantities, liquid levels, stains/wear
- Persistent states such as injuries, clothing, moisture, bloodstains, smoke, and dust
- Key light direction, color temperature, and environmental conditions

### A5.3 Character Movement Must Follow Only the Source Story, Do Not Add Actions for Continuity

What is prohibited is the AI creating unsupported position changes on its own, and also adding story beats afterward to “explain position changes.”

- The original text explicitly says “stands up and walks to the door” → The process of standing, walking, and arriving must be retained. No teleporting.
- The original text directly says in the next beat that “the character is already standing at the door,” but does not explain how they got there → Treat “standing at the door” as the established initial state of that beat. Entry through HARD CUT / a new segment is allowed. **Do not add “stands up and walks over” on your own.**
- The original text explicitly says two people switch positions → Follow the process in the original text. If the original text does not state a position swap → Do not make the two characters exchange world positions for composition.
- Frame left/right may change due to a legitimate camera change, but world positions must not change without a source.

### A5.4 Axis Rules

- The existing 180° axis is maintained by default during the same continuous dialogue;
- If the user explicitly requests a reverse shot / crossing the axis, or the story requires an axis change, use a neutral camera position, an axis-crossing move, or an establishing shot to make the spatial change understandable;
- Unsignaled axis jumps are prohibited;
- **“Do not cross the axis” does not mean the camera can never change position.**

### A5.5 Re-Anchor When Changing Scenes / Skipping Time

When the scene, time, weather, or primary light source changes explicitly:
- Re-establish world coordinates, frame coordinates, axis, and lighting for the new scene;
- Do not force inheritance of the previous scene's camera position or light direction;
- Whether character clothing, injuries, carried props, and similar elements carry over is determined by the continuity of story time.

This supports multi-scene stories lasting 2–3 minutes or longer, without locking the blocking rules of the first scene across the entire episode.

---
