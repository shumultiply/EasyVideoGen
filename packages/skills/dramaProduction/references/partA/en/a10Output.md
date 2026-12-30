## A10. Full-Film Output Structure

Long narratives must distinguish between “full-film planning” and “current batch delivery.” The full-film overview remains in Chinese. The body of each generation segment must use the uniquely matching template from A9.1–A9.5, based on the model routing resolved in step 4 “Resolve the real model” of the workflow skill's main flow.

```text
═══════════════════════════════════════════
Full-Film Overview
═══════════════════════════════════════════
· Target model: {providerId}/{modelId} (family: …, mode: …)
· User's target total duration: (strict / reference / unspecified)
· Hard per-segment limit: {maximum duration allowed by durationResolutionMap} (actual for this run: Xs)
· Theoretical minimum segment count: ⌈total duration / per-segment limit⌉ (lower bound only)
· Actual full-film segment count: X segments (determined by content density)
· Full segment table: G01 … GXX (including each segment duration + global time range + core beats)
· Batch plan: Batch 1 = G01–G0X; Batch 2 = ……
· Current output batch: Batch X
· Segments pending delivery in the next batch: GXX–GXX (write “none” if there are none)
· Master asset table
· Master reference image table (only when the selected model supports reference mode and the user has actually provided reference images): list each image node / asset handle unchanged + its purpose. Used for full-film planning and does not replace each segment's own Reference binding
· Scene/time change table
· World axis for each continuous scene
· Emotional arc in original chronological order
· Key beat labels
· Style
· Camera movement rhythm map
· Duration constraint conflicts (write “none” if there are none)
· Source story fidelity status: must be “passed”; if the source text itself has gaps/conflicts, only note the issues and do not invent story content

─────────────────────────────────────────
Select the unique template based on the result of step 4 “Resolve the real model” in the workflow skill's main flow:
If the target model is Seedance 2.0:
[G01] Use A9.1 “Asset Identifiers + Formal Prompt”
[G02] Use A9.1
……

If the target model is Seedance 2.5:
[G01] Directly use the A9.2 Objective structure, without additionally repeating an entire block of asset identifiers
[G02] Use A9.2
……

If the target model is MiniMax:
[G01] Use A9.3; use A9.3.2 for V1 image-to-video
[G02] Use A9.3
……

If the target model is Wan:
[G01] Use A9.4; use A9.4.2 for wan2.7-t2v
[G02] Use A9.4
……

Other models:
[G01] Use the A9.5 general fallback structure; prefer positive rewrites, and include generic negative words according to model capability
[G02] Use A9.5
……
─────────────────────────────────────────
```

**Long-series rule:** Even if only Batch 1 is currently delivered, plan the subsequent global segments and the current batch's position within the full film first. This prevents logical drift caused by re-segmenting each batch.

**A single shot still needs a segment table.** When there is only one shot or one segment, do not write the full-film overview, but output one segment-table line:

```
Segment table: G01 | 5s | 2 beats | hands: A left free / right holding glass, B left free / right free | crowd: as required by the script
```

When the beat count exceeds `duration / 1.5`, consider splitting the segment first and then writing the prompt; this is an experience hint, not a gate on action-chain density inside one beat. Call `shotPlanCheck` explicitly only when you want to view those hints. Hand occupancy should match the actual submitted ShotIR; a `shotPlanCheck` result does not validate the rendered image.

**A9.2 conciseness rule, Seedance 2.5 only:** The full-film overview explains “why it is divided this way.” The per-segment prompt explains “how this segment is generated specifically.” Do not repeat overview content in every 2.5 `Objective` or `Timeline`.

---
