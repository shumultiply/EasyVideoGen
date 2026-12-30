---
name: productProduction
description: Product advertising rules for selling points, product references and authorization, advertising expression, product appearance fidelity, and product shot organization. Add it on top of the generic video workflow for product ads, product images, or brand films.
metadata:
  version: "1.0.0"
  displayName: Product Production
  author: EasyVideoGen
---

# Product Production

This skill owns product content: selling points, references, authorization, advertising expression, appearance fidelity, and product shot organization. The generic process follows workflow; character, scene, prop, and style assets follow production; story conflict and character performance follow dramaProduction. Model capabilities, interface protocols, reference slots, duration, and audio support come from the real tools and vendor adapters.

> Mode rule: in unattended mode, the main Agent completes the same quality gates itself and adopts the recommended option to continue, without waiting for human confirmation; real payment, permission, and irreversible-operation authorization are still enforced by the server. A `delegatedToAgent` answer means the decision was handed back to the main Agent, not that the step was skipped or failed.
>
> Review rule: when the user explicitly asks for review first, ordinary mode shows the real version and waits for the user's reply before continuing. When the user has not asked to review first, proceed directly within the confirmed scope and authorization; do not impose fixed stage approvals. Real choices, actions beyond existing authorization, irreversible operations, and paid generation still need actual authorization; an ordinary "continue" does not grant new payment authorization.

## When to use

- The user asks for a product ad, brand film, product showcase image, selling-point video, or a shot using a real product reference.
- You need to judge product appearance fidelity, reference scope, selling-point expression, or product shot order.

Do not load this skill for ordinary Q&A, pure canvas work, or a drama without a product.

## Product content contract

1. **Confirm product facts first**: brand, model, real selling points, available reference images, and authorization scope must come from the user or confirmed materials. Without confirmation, do not present generic capabilities as facts about that product, and do not invent model numbers, specs, certifications, or feature text.
2. **Reference and authorization**: prefer a real official product image, confirmed asset, or user reference. Ask the user for explicit authorization before using a reference; when no reference exists, let the user choose "provide a reference" or "accept a generic illustrative look". A boolean alone is not consent.
3. **Appearance fidelity**: body outline, screen ratio, ports, stand, buttons, logo placement, and packaging text must match the confirmed reference. When a generic look is accepted, describe only the permitted visible form and do not add details that do not exist.
4. **Selling points**: every selling point must become a visible action, usage scene, material response, or comparison result; do not stack adjectives. Do not expand unconfirmed selling points as "industry standard".
5. **Advertising expression**: a product ad may have no dialogue; do not force a quarrel into it. People, scenes, and shots serve the product and its selling points. Add dramaProduction only when story conflict is genuinely required; this skill does not replace it.
6. **Product shot organization**: decide the generation unit before ordering shots. Product appearance, hand operation, usage result, and brand visibility must stay continuous; the same product keeps the same reference, color scheme, and structure across shots. Product images use a real reference and the ImagePlan product contract; product videos use the ShotIR product contract, do not read narrative A9, and do not require dialogue.
7. **Acceptance**: product form that differs from the confirmed reference, invented specs/certification text, or a changed product shape are objective failures; color and composition preferences are subjective: ordinary mode lets the user decide, and unattended mode lets the main Agent choose the recommended option under the current valid requirement. Visual quality and product likeness require real inspection; code validation is not visual acceptance.

## Order of use

1. Confirm product facts, references, authorization, and the advertising goal.
2. Read the production skill's character/scene/prop/style rules when assets are needed, then write product shots.
3. Add dramaProduction when character relationships and performance are needed; do not load narrative rules for a pure product showcase.
4. Before generation, present the real model, specs, references, full prompt, and quantity: ordinary mode obtains compute authorization, and unattended mode proceeds under current valid authorization and the server's budget gate. After generation, inspect real outputs; wait for confirmation before adoption only when the user explicitly asked to review first, otherwise adopt within the authorized scope after self-check; in unattended mode the main Agent self-checks and adopts the recommended option to continue.
5. Export follows the workflow delivery contract; frame checks are still required.

## Boundaries

- Do not present project-made Objective, Immutable locks, Preserve, or Avoid wrappers as any vendor's official protocol; vendor formats come from the target adapter's prompt dialect and official fields.
- Do not expand the authorization scope of a product reference, or use an unconfirmed reference as the sole appearance basis.
- Do not rewrite product facts for a selling point, and do not fabricate reviews, test reports, certifications, or usage results.
