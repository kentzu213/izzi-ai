---
name: ads-optimize-creative
description: "Produce evidence-backed, draft-first Meta Ads optimization cards (budget pacing, reversible pauses, safe scaling, creative rotation, and 3-hook creative briefs) with learning-phase protection and explicit rollback notes. Never delete campaigns."
license: MIT
metadata:
  version: "1.0.0"
---

# Draft-First Meta Ads Optimization & Creative Iteration

## Operating Mode (`--draft` Always Default)

Every optimization output must be structured as concrete, reviewable Draft Action Cards containing:
1. **Observation**: exact metric, window, currency, and denominator.
2. **Diagnosis**: root cause layer (`tracking`, `creative`, `targeting`, `sales_funnel`, or `profit_poas`) and confidence.
3. **Proposed Change (Draft)**: smallest reversible action with clear before/after delta.
4. **Expected Impact & Learning-Phase Risk**: explicit note on whether the edit risks resetting Meta's Learning Phase.
5. **Rollback Plan**: exact step to undo the change if metrics degrade after 48-72 hours.

## Non-Destructive & Guardrail Boundaries

- **Permanent deletion is forbidden**: never recommend deleting campaigns, ad sets, ads, audiences, or pixels. Offer `PAUSED`, archiving, labeling, or cloning instead.
- **No single-metric knee-jerk rules**: never recommend pausing or scaling solely from one vanity metric (CTR alone or Cost/Message alone) without checking sample size, attribution coverage, and downstream lead/order quality.
- **Controlled Scaling Discipline**: prefer gradual budget increases of 15-20% every 48-72 hours (or duplicating winning ad sets into a fresh CBO/Advantage+ campaign in `PAUSED` draft state) to protect delivery stability.

## Creative Fatigue & 3-Hook Iteration Framework

When Creative Fatigue is detected (rising Frequency + declining CTR or rising CPL) or when refreshing a winning campaign:
- Generate 3 distinct, concrete creative angles grounded in the business's real offer (never fabricated discounts or unapproved pricing claims):
  1. **Angle 1 - Pain / Problem-Aware Hook**: opens in the first 3 seconds on the buyer's exact frustration or occasion.
  2. **Angle 2 - Proof / Craftsmanship / Social Proof Hook**: real workshop process, close-up detail, customer delivery proof, or transparent comparison.
  3. **Angle 3 - Offer / Consultation Hook**: clear visual CTA encouraging a specific Messenger question (e.g. sizing, space fit, gift consultation) to filter high-intent buyers over casual price-checkers.
- Pair each angle with a short primary-text opening line, visual direction, and suggested Messenger greeting question that qualifies intent cleanly.
