### A9.1 Seedance 2.0 Segment Prompt Template, Asset Identifiers + Formal Prompt

A9.1 executes the A9.0 nine-slot core. T2V writes the full scene and lighting; I2V writes only the changes absent from the first frame and does not restate scene, costume, or prop appearance already in the first frame. Each shot has one camera move and one core action chain, with an end frame at the segment tail.

**Write the full asset identifier block only in the first segment of a scene.** Later segments of the same scene (especially with a first-frame chain or scene reference) write only this segment's changes and inherited anchors, not the whole block. Cross-segment consistency is carried by real reference nodes, not by restating text.

```text
═══════════════════════════════════════════
G0N｜Batch X / Segment N ｜Target model: Seedance 2.0 ｜Segment duration: Xs ｜Global time: MM:SS–MM:SS
═══════════════════════════════════════════

## Asset identifiers

### Characters involved
Character name｜On-screen state overview
- Shot N-1｜00:00–00:XX｜Hands only / actually on-screen / completely off-screen...｜Speaking / not speaking
- Shot N-2｜00:XX–00:XX｜...
(Identity + appearance anchors + world coordinates + frame coordinates + special state + key action in this segment + original synchronized dialogue)

### Scenes and environment involved
Scene name｜Time｜Interior or exterior
- Foreground: door frame, near ground, or occluder on one side of the frame; how much area it takes; whether it blocks the main activity area.
- Midground: the main activity area, key furnishings, the open space where characters will stand, entrances and exits.
- Background: spatial boundary, distant structures, scenery outside windows, walls and light direction.
- Spatial map: the camera is located at..., looking toward...; the subject activity area is in the left/center/right ... of the frame; the entrance is on the ... side of the frame; the window is on the ... side; the axis is...
- Material: floor..., wall..., main furnishings....
- Environment dynamics: a standalone sentence describing visible motion such as wind, dust, puddles, steam, light patches, or screen flicker.

### Key props
Prop name
(Absolute starting position + timeline actions + ending state + prohibitions; packaging text follows A1.3)

─────────────────────────────────────────
【Formal prompt】

Generate a live-action cinematic short film with a total duration strictly limited to Xs.
(Visual style / overall camera description / overall lighting description)

## Character spatial relationships
(World coordinates + frame coordinates, dual-layer; do not write only “continue from the previous segment”)

## Shot N-1｜00:00–00:05｜5s｜Subject + shot size + angle
Shot size and camera move: medium shot, fixed camera; or close shot, slow push-in... (write only one camera move)
Composition and first frame: standing/sitting/crouching/lying, frame left or right, body orientation, eyeline target, what is held, where key props are, camera distance and height, foreground/midground/background.
Action beats (each beat includes scene anchor, subject action, emotion externalization, dialogue or sound effects; shot size and camera move follow this shot's declaration and do not change within the shot):
- 00:00–00:02: scene anchor...; subject action...; emotion externalization...; dialogue/sound effects....
- 00:02–00:05: scene anchor...; subject action...; emotion externalization...; dialogue/sound effects....
Physics: liquid inertia, fabric folds, contact feedback, object weight, and other items directly relevant to this beat only.
End frame: the camera stops at..., and the last thing seen is....

## 00:05｜HARD CUT

## Shot N-2｜00:05–00:10｜5s｜Subject + shot size + angle
...

## Lighting and color
(Key light world direction + frame direction + warm/cool tendency + 3-5 dominant color anchors + exposure logic + continuity with the preceding segment/shot; do not write Kelvin color-temperature numbers)

## Sound
- Dialogue: verbatim...
- Ambient sound: ...
- Physical Foley: ...
- Music: write only when the user explicitly requests it; when not requested, write “no background music, retain only real synchronized sound and ambient sound.”

## Positive lock
(Character absolute positions / prop possession / eyelines / continuity states / characters who should not appear in this shot)

## Text lock
No subtitles, no extra on-screen text, no post-production text overlays; physical packaging/signage text must only preserve the reference asset, with no additions, rewriting, or redrawing.
```
