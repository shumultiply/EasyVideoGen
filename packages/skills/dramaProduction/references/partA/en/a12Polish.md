## A12. Pre-Delivery Optimization (Final Polish, Single Execution)

**A12 is executed only once.** It is not a second storyboard pass, and it does not recalculate segment counts, re-cut beats, or roll back A11.

Optimization is not rewriting. It checks the presentation and executability of A12.1–A12.18 on top of the existing structure. Fix ordinary expression issues directly. Handle structural hard conflicts according to A12.19, without recursively returning.

### A12.1 First-Frame Lock
For the first frame of each shot, clearly specify the applicable items:
- Whether this shot contains characters. If not, explicitly state, “Empty shot, no characters”
- Whether characters are standing / sitting / crouching / lying down
- Characters' left-right positions in the frame
- Relative distance between characters
- Body orientation
- Initial gaze target, state it when the source story specifies a clear object of attention. Otherwise, use only a neutral target that carries no new information, and do not infer new interest / hostility / ambiguity
- What they are holding
- Where key props are placed
- Camera distance and height
- Foreground / middle ground / background

Do not invent items that do not apply.

**Boundary with A9.0 (avoid duplication):** This section establishes the initial state for reference-image/first-frame assets and the first T2V segment. I2V, reference mode, and later segments in the same scene follow the A9.0 density levels and write only the changes absent from the first frame; do not copy these 11 items again. Items that must stay locked are carried by the first frame or reference image, and the body writes only movement, change, and the end frame.

### A12.2 On-Screen Lock Is Executed Per Shot
Use the internal timeline state plan from A4 as the reference. When using compact field templates such as A9.2, even if asset identifiers are not listed separately, the same on-screen constraints must be reflected in Timeline / Immutable locks.

For characters who should not appear in this shot, explicitly state:
- Completely off-screen;
- No face / body / shoulders / hands / reflections / shadows / out-of-focus human silhouettes, select as needed;
- If there is only off-screen synchronized dialogue, clearly state, “voice only”.

Especially for POV shots, detail shots, over-the-shoulder shots, and single-character shots, prevent the model from automatically adding another character.

### A12.3 Optics: Describe the Visible Result, Do Not Depend on Lens Models
- ❌ “85mm f/1.4”
- ✅ “Portrait-like perspective: natural facial perspective, unchanged facial proportions, lightly blurred background”

Lens models and aperture numbers may assist, but the focus is the final visual result; do not recommend “short focal length” in a way that would exaggerate facial perspective.

### A12.4 Camera Contradiction Check
Keep only one primary camera movement logic per shot.
- ❌ “The camera is completely fixed while slowly panning”
- ✅ “The camera is fixed, with only one extremely slow rack focus”

### A12.5 Avoidance Cinematography, Only for Restrained / Subtle Styles
When the user's style is restrained or subtle, prioritize:
- Close-ups of hands / cups / red string / floor edges
- Over-the-shoulder / pillar occlusion / blurred foreground
- Two-person medium shots / fixed long shots

Do not force this rule onto other styles such as action films, broad comedy, or product experiments.

### A12.6 Performance: Behavior Rather Than Abstract Emotion
- ❌ “He is very sad”
- ✅ “He was raising his cup, pauses for about 0.4 seconds, then continues drinking”

Prioritize writing **reactions that already exist in the source story** as visible actions. A pause in gaze / fingers tightening / a cup pausing / lips opening then closing / changes in breathing / shifts in balance may only be used when consistent with source-story reactions, and must not serve as new performance events added by AI.

### A12.7 Micro-Expression Density
Usually 0–2 clear micro-expression events per character per shot. Do not write facial reactions when the shot cannot see the face.

### A12.8 Make Gaze Targets Specific
Only make the target specific when the source story already states that a character is looking at someone / something / a direction. If the original text does not provide an object of attention, do not independently choose a target with story significance.

The natural action sequence may be written as “eyes move first → head follows,” but only to depict an existing looking action from the original text, not to add a new glance.

### A12.9 Avoid Mechanical Synchronization in Two-Person Actions
If the source story itself contains two existing actions that may happen in parallel but are not locked to exact synchronization, they may be slightly staggered in rhythm without changing event order or causality. **Do not add an action for either character, delay a key event, or alter an originally explicit simultaneous relationship merely to make it feel natural.**

### A12.10 Action Causal Chain
Prioritize organizing **existing source beats** into a clear causal chain. If the user's original text genuinely contains multiple actions, retain all of them and allocate them only across shot coverage. Do not delete any source event merely to enforce “one core action per shot.” Decorative actions added by AI should be removed.

### A12.11 Prop Continuity, Within Segments + Relevant Cross-Segment Continuity

For each key prop, check at minimum: **holder, holding hand, if already specified, absolute position, visible / occluded state, quantity, orientation, open/closed state, liquid level / contents, wear, stains / moisture, and end-of-segment destination**.

- Within a segment, scan each time block as “initial state → source-story action → end state.” For continuously linked segments, compare the previous segment's end state with the next segment's initial state according to A8.3.
- If a pen remains held by a character and no source `E##` corresponds to putting it down, handing it over, putting it away, or dropping it, it cannot disappear without cause in the next moment.
- If a prop is not captured in the next shot because of cropping or occlusion, that does not mean the prop has disappeared. The world state remains.
- If the same hand remains clearly visible while the prop is gone without a source, treat it as a continuity failure. If both the hand and prop are off-screen, record only “still held by that character / still in its original position,” and do not alter the state without cause.
- A prop that has been put down cannot return to the hand without a process. An object already handed to B cannot simultaneously appear in A's hand. Quantity cannot increase or decrease without cause.
- `shotPlanCheck` covers only within-beat hand/contact mutual exclusion and prop-holder existence; it has no cross-beat state machine. The cross-beat continuity in this section is a prompt-side audit, not a code-validated state machine.
- Do not force-lock the left or right hand when the source text does not specify it and the shot does not require it. Once a prompt specifies a particular hand for execution, related continuous shots must not switch hands without a process.

Do not restore or reset without cause: a drunk-from cup suddenly becomes full, a wiped stain suddenly returns, an opened door closes without action, a damaged prop automatically becomes intact, or a consumed item recovers its quantity.

### A12.12 Physical Realism
Focus on liquid inertia, fabric folds, contact between hands and props, object weight, table vibration, collision feedback, glass refraction / reflection, and similar details.

### A12.13 Lighting Consistency
Maintain key-light direction, color temperature, and exposure logic within the same continuous scene. For scene changes / time jumps, re-establish them according to A5.5, without forcing inheritance.

Do not suddenly add rim lighting, enhance catchlights, or alter exposure merely because the story is important, unless the user's style explicitly requires it.

### A12.14 Sound
By default, retain only authentic synchronized dialogue and environmental / action sounds. Whether BGM, score, or emotional sound effects are present depends on the user's request. Do not add them automatically when unspecified. Default to no background music.

### A12.15 Original Dialogue + Duration
Dialogue provided by the user must:
- Be copied verbatim
- Not alter wording / change sentence structures / add filler words / repeat / improvise

A12 **must not** solve dialogue overflow by “speeding up the delivery.” Such issues should already have been handled in A11. A12 only fine-tunes pause wording that does not change the structure.

### A12.16 Positive Lock First
Prioritize executable states:
- “Character A remains on the left side of the frame throughout this shot”
- “The cup is held in Character A's right hand”
- “Character B remains completely off-screen throughout this shot”

Then add necessary prohibitions.

### A12.17 Text Lock
By default, state:
- No subtitles
- No additional on-screen text
- No post-production titles / information cards / UI text overlays / watermarks

If the shot includes text on physical assets such as product packaging, signs, or letters:
- With a reference image → preserve the reference asset. Do not add, rewrite, or redraw text;
- Do not require the model to additionally generate “clear, accurate new text”;
- Lock text character by character only when the user explicitly requests readable text.

### A12.17.1 Reference Image Binding Integrity, Reference Mode Models
When the selected model supports reference mode and the user provides reference images, A12 only checks whether bindings are complete and purposes are clear. Do not replace, remove, merge, or independently add reference images during optimization.

- Each relevant segment must retain the real reference node / asset handle required by that segment;
- Do not remove it from the next segment because “the previous segment already has it bound”;
- Do not expand “blocking reference only” into character appearance reference;
- Do not bring backgrounds, unfamiliar characters, or extra props from character reference images into the story;
- Do not rewrite complex text in product reference images as new packaging copy.

### A12.18 Add Unified Constraints as Needed
Select according to the current project:
- Do not add characters / props / dialogue / story actions
- Do not cross the axis without cause / do not exchange character positions without a process
- Do not use MV-style rapid cutting
- Do not use advertisement-style fill lighting / skin smoothing without stylistic basis
- Do not exaggerate depth of field / use unnatural slow motion

**Do not mechanically paste constraints irrelevant to the current shot.**

### A12.18.1 Final Continuity and Continuity Error Risk Audit, Mandatory Before Delivery

After A12 completes the wording polish and before final output, conduct one more **one-way audit**, without returning to A11 or triggering a second A12:

1. **Establish initial-state / end-state snapshots for each segment**: character world positions, poses, orientations, on-screen states, hand occupancy; holders / positions / quantities / states of key props; persistent states of scene doors, windows, furniture, stains, light sources, and so on.
2. **Compare only segment pairs determined by A8 as “continuous association / local state association.”** Do not force-compare character positions in adjacent segments with no continuity relationship. Check only whether the current segment itself is reasonable.
3. **Character continuity error check**: teleportation without source, switching sides without source, standing↔sitting without a process, the same character duplicated as two people at the same world position, contradictions between on-screen / off-screen status and camera-position descriptions.
4. **Prop continuity error check**: disappearance, duplication, hand switching, returning to the hand, quantity changes, open/closed resets, liquid level / stain / damage restoration without source. In particular, check cases where “it was held one second ago, then the same hand is clearly visible and empty the next second.”
5. **Spatial continuity error check**: fixed furniture shifting position, door/window state jumps, characters passing through walls / tables, objects passing through hands, abrupt scale changes between characters and tables/chairs, or nonexistent characters or props appearing in reflections / mirror images.
6. **Generation collapse risk check**: whether high-risk shots have reduced camera movement, occlusion, depth of field, simultaneous contact, and reference conflicts according to A11.4; whether necessary targeted Avoid instructions have been added for the real risks of the current shot.
7. **Story fidelity review**: all corrections may only alter cinematographic expression, locked information, occlusion / visibility descriptions, and shot coverage. Do not add bridging actions such as “puts down the pen,” “picks up the pen again,” or “walks back to the original position” to conceal continuity errors.

If the issue is a contradiction within the AI draft itself, correct it directly in this A12 pass so it aligns with confirmed states. If the source story itself contains a contradiction, preserve the original text and mark “source text conflict” in the full-film overview.

**This section is a prompt-side continuity error risk audit. It does not mean the actually generated video contains no continuity errors. Whether the real video has extra hands or fingers, fused limbs, changing faces, props appearing / disappearing, clipping, mirror-image errors, and so on must be separately accepted through result review when the media is actually readable.**

### A12.19 Optimization Boundaries and Termination Conditions, Preventing Infinite Loops

A12 must not alter:
- User's original dialogue
- **The actions, reactions, event count, actors, recipients, props, information, or causal relationships of any source-story `E##`**
- **Ambiguous identity hierarchies in the user's original text, for example, “parents / guardians / adults” must not be independently made more specific**
- Core story intent
- Beat order confirmed in A11
- Full-film actual segment count / duration of each segment
- Global segment numbers / Batch plan
- Key asset identities
- Confirmed world coordinates logic

A12 may only:
- Make descriptions more specific and executable
- Complete first-frame / on-screen locks
- Reduce excessive performance
- Add descriptions for physics, lighting, sound, and continuity
- Clean up contradictory wording

**Distinguishing conflict sources:**
- If the conflict is an expression error caused by the AI draft itself, for example, the same shot states that both the left and right hand hold the cup → directly correct it in A12 to match the state confirmed in A11;
- If the conflict comes from the user's source script itself, for example, two mutually exclusive positions are explicitly stated at the same time → do not independently alter the story. Mark “source text conflict” in the full-film overview.

**Termination rule:** After A12 is completed once, only conduct the final checklist. Do not return to A11 or trigger a second A12.

Final checklist:
- [ ] All source-story `E##` appear, and their order, actors, objects, and dialogue are unchanged
- [ ] Timeline contains no newly added story action without a source `E##`
- [ ] No added backstory, prop origins, or unauthorized specification of ambiguous characters
- [ ] All applicable first-frame items are complete
- [ ] On-screen state in every shot matches A4
- [ ] The subject, environment, and visible states carried by the first frame/reference are locked; the body only adds changes according to T2V/I2V/reference-mode density, without repeating the complete appearance per shot. Crowd/dynamics are checked only when the script, user setting, or an explicit design proposal requires them; no invented people merely because the place is public.
- [ ] Every recognizable person has wardrobe, hair/accessories, makeup, and facial state locked in the first frame, reference, or first appearance; later segments write only changes. When the source story has a crowd, background extras are written with occupation/age group, palette, action type, and specific detail rather than "passers-by".
- [ ] No camera contradictions
- [ ] Performance is visible and not overloaded
- [ ] Gaze targets are specific
- [ ] Prop / physics / lighting continuity is maintained
- [ ] All adjacent segments have had their association type determined according to A8. Segments with continuity relationships have consistent character positions / poses / orientations, while unrelated segments have not been incorrectly hard-locked
- [ ] Key props have no disappearance, duplication, hand switching, return to hand, quantity change, or state reset without source. Frame cropping / occlusion has not been mistaken for world-state change
- [ ] Spatial / door-window / furniture / reflection / mirror-image / clipping and other continuity error risks have been audited
- [ ] High-risk shots have completed the A11.4 generation stability precheck and received targeted complexity reduction
- [ ] Original dialogue is unchanged
- [ ] No AI-added subtitles / text overlays
- [ ] Physical text is handled as reference assets
- [ ] No structural rollback / no loop
- [ ] If using A9.2 (Seedance 2.5), the final delivery contains only fields permitted by A9.2, with no legacy three-section shell, 2.0 shell, or shot-numbered primary structure
- [ ] The template matches the family + mode resolved in step 4 “Resolve the real model” of the workflow skill's main flow, and duration / resolution / aspect ratio / reference limits do not exceed the model descriptor
- [ ] Generated reference images, if any, are used only for Reference binding, their appearance is labeled as a design proposal, and they do not improperly introduce blocking / lighting / story content, supplementary for A1.2 case two

**Checklist complete → output the final version.**

---

═══════════════════════════════════════════

---
