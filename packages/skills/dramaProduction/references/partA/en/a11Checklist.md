## A11. Structural Validation, the Only Structural Correction Stage Before A12

A11 handles structural issues such as “whether it can be generated” and “whether the story has been compressed incorrectly.” A12 only polishes wording and presentation.

### A11.1 Validation Checklist
- [ ] Has an `E01 / E02 / E03...` source story ledger been established, using the user's latest explicit instructions / original story as the source of truth?
- [ ] Has the type been identified: brand visual film / KOC / narrative short? No dialogue was forced into a brand visual film, and “no dialogue” was not used to dodge the conflict requirement of a narrative short?
- [ ] Has the narrative short passed the A2.0 story conflict gate: protagonist's goal, blocker, failed first attempt, and the choice that causes the turn all exist, without substituting extra selling dialogue for conflict? Brand visual films and KOC pieces are not forced through these four questions.
- [ ] Does every scene's dialogue do at least one of: change a judgment, apply pressure, expose a misunderstanding, force a choice, change a relationship, or lead to the next action? Is it more than explaining the image or reciting selling points?
- [ ] Can every event that changes story state in the final Timeline be mapped to an `E##`, with no newly added action lacking a source?
- [ ] Have no user story events been added, deleted, replaced, reassigned, or reordered?
- [ ] Have ambiguous roles such as “parents / guardians / adults” not been arbitrarily specified as father/mother/a second person?
- [ ] Has no backstory been added for continuity by tracing prop origins or adding opening, extracting, taking, blocking, or other preceding actions?
- [ ] Have all atomic beats been registered in original order, rather than retaining only five categories of key points?
- [ ] Has the emotional arc not been used to reorder the story?
- [ ] Has the theoretical minimum segment count only been used as a lower bound, without forcing the actual segment count to equal it?
- [ ] Is every segment ≤ the model's hard per-segment limit?
- [ ] Does the finished video meet the user's total duration? When the natural rough cut differs from a strict total, are the real duration and proposed cut points shown to the user for a decision, instead of forcing a match during generation or insertion?
- [ ] Can all dialogue be fully spoken within its assigned time window at a natural speaking pace?
- [ ] Do serial actions, reactions, and necessary pauses have real time, without relying on teleportation or unnaturally fast speech?
- [ ] For long narratives, is there a complete full-film segment table before delivery by Batch capacity?
- [ ] Is the A4 character on-screen state planned along the timeline and consistent with the final body?
- [ ] Has every adjacent generation segment been classified as “continuous relationship / local state relationship / no continuous relationship,” without forcing unrelated segments to inherit state?
- [ ] Do hand/prop/contact references, hand occupancy/contact mutual exclusion, contact hands registered, prop-holder existence, dialogue rate, planned duration vs requested duration, and model reference/duration limits conform to the submission checks? The submission path enforces these structure and model limits. Beat count is only an optional experience hint: call `shotPlanCheck` explicitly to view hints; ordinary generation does not require calling it first.
- [ ] Can the characters' world positions, relative relationships, poses, facing directions, and hand occupancy in all continuously related segments enter the next segment's initial state from the previous segment's end state without contradiction?
- [ ] Have all key props completed a “holder / position / quantity / state / visibility” chain check, with no unexplained disappearance, duplication, handoff, restoration, or teleportation?
- [ ] Are changed in-scene states of doors, windows, furniture, stains, liquid levels, damage, weather, and light sources reasonably inherited in relevant segments?
- [ ] Has a generation stability precheck been performed to avoid placing high-risk human/hand/prop interactions, complex camera movement, occlusion, and multiple reference conflicts into one shot at the same time?
- [ ] Have `providerId` / `modelId`, family, `mode`, `durationResolutionMap`, `ratios`, reference limits, and native audio capabilities been parsed and recorded according to step 4 “Resolve the real model” of the workflow skill's main flow?
- [ ] Does the template uniquely match family + mode (Seedance→A9.1/A9.2, MiniMax→A9.3, Wan→A9.4, others→A9.5)?
- [ ] Are every segment's duration, resolution, and ratio within model-allowed values and consistent with the target node's actual configuration?
- [ ] Does the number of reference materials stay within the mode limit (Seedance 2.0: image9/video3/audio3, Seedance 2.5: image30/video10/audio10, Wan 3.0: image10/video5/audio5)?
- [ ] Has reference binding been written for a mode unsupported by the model, such as `wan2.7-t2v` or MiniMax V1 multi-reference? It must be removed.
- [ ] If the target model is Seedance 2.0, is A9.1 “Asset Identifiers + Formal Prompt” used?
- [ ] If the target model is Seedance 2.5, is the A9.2 `Objective / Reference binding / Immutable locks / Target duration / Timeline / Visual direction / Audio direction / Preserve / Avoid` structure used?
- [ ] If the target model is MiniMax, is A9.3.1 / A9.3.2 selected based on V2/V1, without writing V1 as multi-reference mode?
- [ ] If the target model is Wan, is A9.4.1 / A9.4.2 selected based on mode, and does `wan2.7-t2v` have no reference material whatsoever?
- [ ] If the target model does not belong to the above families, is the A9.5 general fallback structure used, with generic negative words handled according to model capability?
- [ ] If A9.2, Seedance 2.5, is used, does the final body pass the A9.2.0 format hard gate: apart from the segment header and A9.2 allowlisted fields, are there no other top-level structures or additional analysis blocks?
- [ ] If A9.2, Seedance 2.5, is used, does `Timeline` use only time blocks + continuous natural language, without establishing another shot-numbering system as the primary organizational structure?
- [ ] If the user provided reference images, does every relevant segment list the required real image nodes / asset handles unchanged in its own `Reference binding` or corresponding reference binding field?
- [ ] Does `Reference binding` list only the reference assets truly needed for this segment, using “real node / handle + concise asset identifier”? Are user-specified use restrictions such as “blocking only / clothing only / product only” preserved?
- [ ] Has using “same as above / use the previous segment's reference image” instead of rebinding within this segment been avoided?
- [ ] Is the A9.2 `Timeline` “time blocks + continuous natural language,” without degrading into a collection of camera/action/performance subheadings?
- [ ] Does A9.2 avoid repeating the full A4 asset list as a block, instead compressing necessary information into the corresponding fields?
- [ ] Does every segment contain all nine slots: subject, scene environment, spatial and positional relations, lighting and color, wardrobe and micro-expression, action, camera movement, emotion externalization, sound; are missing items filled rather than replaced with “atmosphere” or “cinematic feel”?
- [ ] For multi-character, multi-prop, or blocking scenes, are screen left/right, front/back occlusion, relative distance, and exit/entry direction written, rather than only “the two stand together”?
- [ ] Does the scene block clearly write foreground, midground, background, material, spatial map and screen direction, and environment dynamics; is environment dynamics a standalone sentence?
- [ ] Does the lighting block clearly write key light direction, warm/cool tendency, 3-5 dominant color anchors, and exposure logic, without Kelvin color-temperature numbers?
- [ ] Does T2V write all nine slots; does I2V write only the changes and movement absent from the first frame without restating details already in the first frame?
- [ ] Does every shot have only one camera move or an explicit fixed camera, without stacking multiple movements in one shot; does every shot write an end frame?
- [ ] Is each time block organized as “scene anchor → shot size and camera move → subject action → emotion externalization → dialogue or sound effects,” without cramming multiple beats into one sentence?
- [ ] Has emotion been converted into visible action, without directly writing abstract words such as “sad,” “nervous,” or “angry”?
- [ ] Does the audio slot include dialogue, ambient sound, and physical Foley; when the user has not requested music, is no BGM explicitly stated?
- [ ] If the target model is MiniMax Hailuo, does every shot write a bracketed camera command or an explicit fixed camera, with no more than 3 commands per bracket and sequence connected by then?
- [ ] Are the signs, packaging, model numbers, and brand marks required in frame explicitly written; when not needed, is only “no subtitles, no extra on-screen text” written?
- [ ] Is every segment self-contained in world coordinates + frame coordinates, rather than using “same as above / continue from the previous segment”?
- [ ] Are continuous scene-state inheritance and re-anchoring after scene changes correct?
- [ ] Do transitions between segments satisfy A7.3?
- [ ] Are continuous action cuts kept within the same generation segment whenever possible?
- [ ] Is dialogue copied verbatim from the original?
- [ ] Have post-production subtitles/text overlays not been handed to the generation model? Is text on physical assets handled according to A1.3?
- [ ] When generating a reference image without a reference library, is it used only for Reference binding, is its appearance labeled as a design proposal, and does it avoid unauthorized control of blocking, lighting, or story? (Supplement to A1.2 Case Two)
- [ ] Are time blocks continuous with no unexplainable gaps; does each time block carry only one main state change and end with an observable end state?
- [ ] Are trigger moments (whole-second timestamps or event triggers) written for actions, sounds, and transitions; are niche camera terms supplemented with observable on-screen results?
- [ ] Are global constraints (no subtitles, no watermark, no BGM, etc., unless the user requests them) explicitly written; when several constraints cannot hold at once, is the protection priority stated?
- [ ] Does every segment carry micro-motion, physical feedback, and material light response, without wax-figure over-smoothed descriptions? (A9.0 Realism density)
- [ ] Are scene constants written in full only in the first-appearance segment or carried by reference / first frame; do later same-scene segments avoid verbatim copying of the whole scene paragraph? (A9.0 Cross-segment inheritance and de-duplication)
- [ ] When text-to-image is unavailable or an adjacent continuous segment must carry directly from the previous segment's frame, is the flow switched to serial segments + frame-capture anchors + first-frame chain, with frame-capture anchors registered in the visual anchor index? (A1.2 Case Two Supplement B)

### A11.2 Limited Correction Mechanism, Preventing Infinite Loops

If issues are found after the first inspection:
1. Consolidate all failed items at once;
2. **Perform only one round of centralized structural corrections.** Structural corrections may only adjust segment boundaries, shot allocation, time budgets, cinematographic expression, and locked information. They **must not modify the event content, performer, object, quantity, order, or dialogue of any `E##`**;
3. After correction, recheck only affected items and their direct continuity;
4. Then proceed to the A11.3 story fidelity audit and A11.4 generation stability precheck. Proceed to A12 only after everything passes.

**A11 ↔ A12 recursion is prohibited.**

If hard conflicts remain after one centralized correction round, where user requirements cannot be simultaneously satisfied, for example a strict 30s duration while naturally reading the original dialogue already exceeds 30s, preserve the user's original text and clearly explain it under “Full-Film Overview | Duration Constraint Conflicts.” Do not continue recalculating indefinitely.

### A11.3 Story Fidelity Audit, Required Before Entering A12

Perform a one-way comparison without showing the internal ledger to the user:

1. Read `E01 → E02 → ...` in order from the source story ledger;
2. Confirm that every `E##` appears in a final generation segment and that the performer / object / dialogue / order have not changed;
3. Reverse-scan all actions in the final Timeline that change world state. If no source `E##` can be found, remove the AI-added action;
4. Cinematography, composition, shot size, focus, direct physical consequences of existing actions, and Foley may exist without an `E##`, but must not create new story facts;
5. If removing an AI-added action raises the question of “where did this state come from,” directly treat the user-provided state as the initial state of that beat, without adding backstory;
6. If the source text itself contains gaps or conflicts, preserve them and note them in the full-film overview. Do not create bridges on your own.

**The audit goal is not to make the story smoother, but to confirm that the final prompt and the user's story are the same thing.**

### A11.4 Generation Stability Precheck, Reducing the Probability of Visual Breakdown · Mandatory

This section only reduces generation risk. **It cannot promise that model output will never break down.** The goal is to eliminate prompt burdens most likely to cause character deformation, hand errors, prop disappearance/duplication, frame-structure melting, and identity drift in advance. Do not delete story content or alter events in the name of “stability.”

#### A11.4.1 High-Risk Triggers

When any shot includes one of the following, mark it as high risk and proactively reduce complexity:
- 3 or more subjects moving substantially, occluding each other, or making contact simultaneously;
- Both hands/multiple people simultaneously operating small props, handing them off, fastening buttons, pouring liquid, wiping, or performing other precise contact, while also requiring complex camera movement;
- Large body movements such as a character rapidly turning, crouching and standing, landing, dressing/undressing, or multiple people changing positions, occurring simultaneously with close-up hand detail;
- Compositions involving mirrors, glass, strong reflections, transparent containers, or multiple shadows that can easily duplicate people/limbs/props;
- Product packaging, small text, fingers, liquids, or mechanical structures that must be accurate at close range while also moving/rotating rapidly;
- The same shot simultaneously requiring extremely shallow depth of field, heavy occlusion, rapid camera movement, precise contact, and multi-character performance;
- This segment cites too many reference images, and multiple images have potential conflicts regarding the same character, clothing, scene structure, or product form;
- The prompt itself contains mutually exclusive requirements, such as “the character remains completely still” together with “rapidly changes position,” or “the hand always holds a pen” together with “the same shot completes another action empty-handed.”

#### A11.4.2 Risk Reduction Order

When encountering high risk, handle it in the following order until the prompt is no longer overloaded:
1. **Remove irrelevant control, not story content.** Remove shot terminology that does not affect this shot, generalized negative terms, irrelevant material details, and unused references. Retain only the locks truly needed for the current shot.
2. **Simplify the camera first.** For precise hand/prop contact, prioritize a fixed camera or one smooth movement. Do not combine dolly movement, orbiting, fast pans, and strong rack focus at the same moment.
3. **Keep key contact fully visible.** For actions such as handoff, taking, wiping, opening, and closing, choose a shot size that shows both the relevant hands and prop, avoiding complete obstruction at the critical contact point by the frame edge, body, or foreground.
4. **Reduce depth-of-field conflicts.** When key hands, props, and contact surfaces must all be distinguishable, do not use extremely shallow depth of field that fully blurs any one of them.
5. **Do not let complex action and complex cinematography compete for the same moment.** If the source story allows shot splitting, use existing `E##` boundaries to have different complex interactions carried by separate storyboards. If the source story explicitly requires simultaneous occurrence, keep them simultaneous but reduce camera movement, background dynamics, and irrelevant performance complexity.
6. **Keep only reference images truly needed for this segment.** If multiple references for the same object have different purposes, explicitly define their respective scopes. If they conflict, handle them according to A1.2.1. Do not let the model blend them on its own.
7. **Add targeted Avoid terms for high-risk segments, rather than piling negative terms across the whole film.** Based on the actual risk of the shot, you may add: no extra arms/fingers, limb fusion, facial identity drift, prop duplication/disappearance, objects passing through hands/tables, body mesh penetration, geometry melting, extra people in reflections, etc. Do not add them mechanically if the risk is absent.
8. **Only re-storyboard/re-segment when still overloaded.** Only use existing source beat boundaries. Do not delete, add, reorder, or alter simultaneous relationships.

#### A11.4.3 Stability Passing Criteria

Before entering A12, confirm:
- Every shot has a clear primary viewing task;
- The number of characters, limb contacts, number of props, and action causality can all be fully understood at the current shot size;
- The camera has no mutually contradictory movement commands;
- There are no unnecessary mirror/reflection requirements that could induce duplicate subjects;
- Reference binding does not compete for the same dimension;
- Key character identity, clothing, product structure, and key props are locked in appropriate fields;
- `Avoid` for high-risk segments targets only real risks and is not a list of dozens of generalized negative terms.

---
