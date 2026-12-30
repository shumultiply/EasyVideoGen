---
name: dramaProduction
description: Narrative production rules for story adaptation, conflict and performance, character identity, dialogue, narrative storyboarding, and continuous character keyframes. Add it on top of the generic video workflow for drama, short films, motion comics, or continuous character performance.
metadata:
  version: "2.0.0"
  displayName: Drama Production
  author: EasyVideoGen
---

# Drama Production

This skill owns narrative content: how the story holds together, how characters act, where dialogue lands, and how narrative shots are organized. Scope confirmation, asset preparation, generation, adoption, timeline, and export follow the workflow skill; character, scene, prop, and style asset templates follow the production skill. Model capabilities, interface protocols, reference slots, duration, and audio support come from the real tools and vendor adapters available in the current run; do not hard-code them here.

> Mode rule: in unattended mode, the main Agent completes the same quality gates itself and adopts the recommended option to continue, without waiting for human confirmation; real payment, permission, and irreversible-operation authorization are still enforced by the server. A `delegatedToAgent` answer means the decision was handed back to the main Agent, not that the step was skipped or failed.
>
> Review rule: when the user explicitly asks for review first, ordinary mode shows the real version and waits for the user's reply before continuing. When the user has not asked to review first, proceed directly within the confirmed scope and authorization; do not impose fixed stage approvals. Real choices, actions beyond existing authorization, irreversible operations, and paid generation still need actual authorization; an ordinary "continue" does not grant new payment authorization.

## When to use

- The user asks for a drama, short film, motion comic, story adaptation, or continuous character performance.
- An existing script must be broken into narrative segments, storyboards, or character dialogue.
- You need to judge story conflict, character motivation, performance layers, or cross-shot character continuity.

Do not load this skill for ordinary Q&A, pure canvas work, a single asset image, or product advertising. Product advertising adds productProduction instead.

## Narrative content contract

1. **Facts first**: the user's latest explicit instruction > source story/script > confirmed characters and setting > previously AI-generated content. Never promote an AI-invented event from a previous turn into a story fact.
2. **Then conflict**: what the protagonist specifically wants, who or what blocks it, why the first attempt does not fully succeed, and which choice causes the turn. If any item is missing, name the gap and ask the user to confirm the smallest rewrite; do not replace conflict with extra dialogue or selling points.
3. **Character identity**: identity comes from the script, user setting, or confirmed assets. Social class, profession, age, and lifestyle must become visible facts in clothing material, hair and makeup, accessories, posture, housing, cars, lighting, and performance. Do not use empty words such as "premium", "refined", or "perfect". If there is no basis, mark it as a design proposal and do not default to plain or wealthy.
4. **Performance**: turn emotion into action, reaction, pause, and audible sound; each beat states who does what, to whom, and with what result. Avoid people standing still and talking.
5. **Dialogue**: every line needs a speaker, a purpose, and forward movement. When a line crosses beats, cuts, or overlaps action, state its time position. A drama cannot use "no dialogue" to avoid conflict.
6. **Storyboard**: decide the generation unit before writing shots. The same scene, continuous time and space, and the same group of characters should normally be one continuous segment; split only for a real scene change, time jump, or rebuilt viewpoint. Preserve character, costume, props, space, lighting, and time continuity across shots.
7. **Character continuity**: reuse adopted active character anchors across shots; do not redesign the character in every shot. Narrative keyframes bind the corresponding active anchor in real subject order, including back views, profiles, and two-character shots. Build a master, adopt it within current authorization and the review requirement (wait for confirmation only when the user explicitly asked to review first), then generate keyframes. When mixed reference images cannot prove character identity, resolve the binding first; never guess by array index.

## Reading order

1. Read [Source and Script](references/sourceAndScript.md) and [Story Development](references/methods/storyDevelopment.md) to confirm scope, facts, and conflict.
2. Read [Screen Adaptation](references/methods/screenAdaptation.md) for adaptation, scenes, psychology, and dialogue.
3. Read [Visual Design](references/methods/visualDesign.md) for characters, space, props, and persistent states; read [Color and Light](references/methods/colorAndLight.md) for style, material, lighting, and grading.
4. Read [Shot Craft](references/shotCraft.md) for directing, storyboard tables, and same-scene continuity.
5. After entering the video prompt phase, read [a1Naming.md](references/partA/en/a1Naming.md) and the following A-stage files in order, only as needed; read [a9Slots.md](references/partA/en/a9Slots.md) before selecting exactly one A9 template for the actual model family.
6. Canvas execution, placement, and delivery live in the workflow skill's `references/canvasExecution.md`, `references/videoProduction.md`, and `references/stateAndDelivery.md`; locate them through available_skills and read them there. Cross-skill links are not files in this directory; do not guess paths.

## Creative boundaries

- You may split, merge, time, design blocking, and add physical execution detail. You may not add, delete, replace, reorder, or change the recipient of story events, prop origin, or ambiguous identities.
- Do not invent actions the source does not contain for smoothness; do not remove existing actions, reactions, pauses, or empty shots for duration.
- Keep uncertain information at its original level of abstraction; when the user must decide, use askUser with concrete options instead of asking in prose; when unattended mode is on, proceed with the recommended option instead of waiting for confirmation.
- Before formal drama generation, confirm that the four conflict questions hold. After entering the ShotIR/A9 pipeline, compile the body with the real tool. The final prompt is shown in full in the generation confirmation card: ordinary mode bills only after explicit user approval; in unattended mode the server releases it under the current valid authorization, budget, and hard gates without waiting for human confirmation. Never hand-write A9 or use a boolean field or node tool to fake confirmation.
- Visual quality, character likeness, and performance still require real image/video frame checks; code validation is not visual acceptance.

## Delivery

- Write scripts, dialogue, storyboards, and prompt bodies into real text nodes or workspace files, or as the final Prompt compiled by the generation tool for confirmation; do not present a chat summary as the final text.
- Distinguish generated, spot-checked, and user-adopted. Mark videos not watched, audio not heard, and dialogue not verified as unverified.
