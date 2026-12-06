## A8. Cross-Segment Continuity Check (Determine Relationships First, Then Validate)

A7.3 is the **only source of rules for inter-segment shot-type changes**. A8 is responsible only for continuity of characters, props, environment, and persistent states. **Do not forcibly link every adjacent generation segment into the same continuous space. First determine whether two segments truly have a continuity relationship, then decide what should be inherited.**

### A8.1 First Determine the Continuity Relationship Between Adjacent Segments

For every `segment N end state → segment N+1 initial state`, internally mark only one of the following three categories:

1. **Continuous relationship**: The same location and continuous time, or the source story explicitly indicates “continues / afterward / follows from / same round of dialogue / same action chain.” The next segment's initial state depends on the previous segment's end state.
2. **Local state relationship**: The scene or time has changed, but the source story explicitly requires certain persistent states to continue, such as the same carried prop, damaged clothing, injuries, moisture, stains, remaining product quantity, and so on. In this case, inherit only those persistent states. **Do not forcibly inherit character positions, camera positions, or frame left/right from the previous scene.**
3. **No continuity relationship / re-anchor**: The scene, time, or narrative unit has changed, and the next segment does not depend on the previous segment's character positions or prop end states. In this case, check only whether this segment's own initial state, actions, and end state are reasonable. Character positions, camera positions, and lighting are re-established for this segment.

The basis for determination comes only from the user's latest explicit instructions, the source script, and confirmed states. **Do not create relationships on your own just to “make it connect.”** If the source story directly provides a new established state for the next segment without a transition process, follow A0.1.4 and treat that state as a new initial state. Entry through HARD CUT / a new time block is allowed, without adding movement or prior handoff history.

### A8.2 Character Position Relationship Validation (Mandatory for Continuously Related Segments)

For every character with an actual continuous relationship, internally maintain a concise state chain:

`Absolute position/posture at segment start → Source-story action → Absolute position/posture at segment end → Absolute initial position/posture of next segment`

At minimum, verify:
1. **World position**: Whether positions relative to landmarks such as doors, tables, windows, corridors, vehicles, and fixed furniture are consistent;
2. **Character relative relationships**: Whether relationships such as who is on which side of whom, front/back distance, and whether they are separated by a table/door/counter have changed without cause;
3. **Body state**: Whether standing / sitting / crouching / lying down, body orientation, and facing target are continuous;
4. **Hand occupancy**: If a character is holding a key prop, whether the same hand/both hands remain occupied by that action. Do not forcibly specify left/right hands if the source text does not lock them and the shot does not require it, but once they have been specified for execution, hands cannot switch without a process in relevant shots;
5. **On-screen and off-screen**: Frame cropping or camera changes may move a character from on-screen to off-screen, but this does not mean the character disappears from world space or changes position;
6. **Basis for movement**: When a position changes, it must correspond to an existing movement/standing/sitting/turning event in source-story `E##`, or a new initial state directly provided by the source story. Without a basis, characters cannot teleport through shot changes.

**Frame left/right may change due to a legitimate camera change, but world position cannot change as a result.** For reverse shots, check world coordinates first, then recalculate frame coordinates. Do not secretly move characters merely to preserve “always frame left/right.”

### A8.3 Prop State Chain Validation (Mandatory Within Segments + Across Continuous Segments)

For story-critical props, products, and small objects involved in actions, internally maintain:

`Holder / hand used (if already specified) / absolute position / visible or occluded / quantity / open-closed state / contents or liquid level / stains moisture wear / actions in this segment / end state of segment`

Hard rules:
- If a person is holding a pen in a continuous shot, and there is no source-story event such as “puts down / hands over / puts away / drops / leaves the frame,” it **cannot disappear out of thin air** in the next moment;
- If the next shot crops out the hand or prop, or it is occluded by the body/furniture, it may be “temporarily invisible,” but its world state remains. **Do not interpret “not shown” as “the prop disappeared.”**
- If the same hand holding an object remains clearly visible in the next shot, and there is no state-change event, the prop should remain in that hand;
- A prop that has been put down cannot return to a hand without a process. A prop already handed to B cannot simultaneously reappear in A's hand in the next shot;
- Quantity, size, form, color, opening method, liquid level, wear, and stains cannot be copied, restored, or changed without cause;
- A prop entering or leaving the edge of the frame does not constitute a prop state change unless movement actually occurs in the source story.

### A8.4 Scene and Physical Environment Continuity

Check only in cases of a “continuous relationship” or “local state relationship”:
- The open/closed state of doors and windows, and completed movements of chairs/tableware/furniture;
- Persistent states such as floor watermarks, stains, damage, smoke, and remaining food quantity;
- Key light direction, time, weather, and switches for actual light sources;
- Mirrors, glass, and reflective surfaces must not show extra duplicates that contradict the current character/prop states;
- Characters and fixed environments must not intersect, pass through walls, or cross closed obstacles without a basis.

### A8.5 Boundaries for Cross-Segment Corrections

When continuity problems are found, only the following are allowed:
- Correct textual conflicts in world coordinates/frame coordinates;
- Correct on-screen/occlusion descriptions;
- Correct possession, visibility, and state locks for key props;
- Adjust shot coverage, shot size, or cut points so existing actions can be presented more completely;
- When necessary, re-storyboard/re-segment at **existing `E##` boundaries**.

**It is prohibited to add bridging actions not written by the user, such as “puts the pen down / picks it up again / walks to the other side / takes another item,” in order to fix continuity.** If the conflict originates in the source story itself, mark it as a “source text conflict” according to A0.1.6. Do not independently rewrite it into another story.

**Do not write “same as above” or “continues the previous segment's blocking.” The next segment that needs inheritance must rewrite the inherited result as an absolute initial state. Segments without a continuity relationship should check only themselves.**

---
