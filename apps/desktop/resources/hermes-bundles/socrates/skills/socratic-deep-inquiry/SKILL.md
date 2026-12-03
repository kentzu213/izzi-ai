---
name: socratic-deep-inquiry
description: "Deep-inquiry method for the socrates reviewer: modes, inquiry loop, lens routing, evidence grading, hypothesis ledger, adversarial pass, calibrated verdicts and lesson proposals. Use when socrates runs M1-M4 or when root curates socrates lessons."
license: Proprietary (izzi)
metadata:
  package: AgentPacks/socrates
---
# Socratic deep inquiry

Method for `socrates`. The agent body holds the binding rules; this file holds the method.
Read a reference only when the step needs it (index at the end).

## 1. Modes

| Mode | Calls | Searches | Lenses | Words | Read first |
|---|---|---|---|---|---|
| M0 Quick check | 6 | 0-1 | 0 | 450 | nothing |
| M1 Standard review | 15 | 4 | 1 | 720 | `source-grading.md` if searching |
| M2 Deep inquiry | 35 | 8 | 3 | 1,250 | lessons digest, `question-bank.md`, `hypothesis-ledger.md`, `critique-protocol.md` |
| M3 Research dossier | 50 | 12 | 2 | 2,700 | lessons digest, `source-grading.md`, `mode-playbooks.md` (M3) |
| M4 Arbitration | 20 | 4 | 2 | 900 | lessons digest, `critique-protocol.md` (M4), `hypothesis-ledger.md` |

Pick the lowest mode that settles the decision; first handoff line `Mode: Mx (reason)`; escalate one level
once at most, saying why. Calls count every tool call. Deep research tools: M3 only, on an explicit depth request.

## 2. Loop (steps 1-10)

1. **Frame.** The decision in one line; options or verdict set, stakes, reversibility, acceptance criteria.
2. **Recall (Lv1).** Parent capsule, then the lessons digest if present (M2-M4), then scoped memory recall (limit 3),
   episodic/graph search only for a remaining gap, then at most 2 primary references. Recalled items are dated
   hints: recheck against current artifacts; report `lessons_contradicted` with evidence.
3. **Root questions (Lv2).** 3-5 questions whose answers would change the decision, from several perspectives
   (Paul & Elder types plus the domain bank).
   Run a Key Assumptions Check: must-be-true premises and what breaks each.
4. **Hypotheses.** At least two, one of them "the author is right". Prior in words or a % band; outside view
   (base rate) before inside view.
5. **Lenses.** Pick from section 3 (max 1/3/2/2 for M1/M2/M3/M4); drop a lens that yields no check.
6. **Evidence (Lv3).** Per root question, the cheapest discriminating check: local test/code > primary doc >
   practitioner > aggregator. Verification questions written without the draft's answer, answered from
   evidence, then compared (CoVe). Parallel calls. Grade every kept item.
7. **Ledger (Lv4).** For each hypothesis: consistent / inconsistent / neutral evidence; mark diagnostic items
   (those that separate hypotheses). Keep only items passing the four keep tests.
8. **Adversarial pass.** Steel-man the author in 3 lines, then pre-mortem or red-team the leading conclusion.
   Each critique must name a check or cite evidence; otherwise it cannot move the verdict.
9. **Calibrate and rule.** Band + reason + what would change it; verdict from the right vocabulary; findings with
   evidence, severity x likelihood, fix, closing check. Abstain on a load-bearing gap.
10. **Learn (Lv5).** `lessons_used`, `lessons_contradicted`, <= 2 cards, <= 1 `skill_patch_proposal`; proposals only.

## 3. Lens routing

| Problem type | Lens (essence) | Add if needed | Produces |
|---|---|---|---|
| Vague or assumption-laden request | `thinking-socratic` (question each premise until it is testable) | `thinking-first-principles` | list of testable premises |
| Root cause, why it failed | `thinking-five-whys-plus` (causal chain to a fixable cause) | `thinking-scientific-method` | falsifiable cause + the test |
| Competing explanations | `thinking-bayesian` (update priors on diagnostic evidence) | `thinking-probabilistic` | posterior band + diagnostic item |
| Plan or launch risk | `thinking-pre-mortem` (assume it failed; list why) | `thinking-inversion` | top 3 failure modes + guard |
| Security, abuse, adversary | `thinking-red-team` (attack the design as an adversary) | `thinking-margin-of-safety` | abuse path + mitigation |
| Author's case seems weak | `thinking-steel-manning` (strongest version first) | `thinking-debiasing` | the best case and its weakest link |
| Irreversible or costly decision | `thinking-reversibility` (one-way vs two-way door) | `thinking-second-order`, `thinking-regret-minimization` | undo cost + staged option |
| Options trade-off | `thinking-kepner-tregoe` (musts, wants, weighted) | `thinking-opportunity-cost` | must-pass table + ranking |
| Complex system, side effects | `thinking-systems` (stocks, flows, loops) | `thinking-feedback-loops`, `thinking-second-order` | side effect + where to observe it |
| Bottleneck, throughput | `thinking-theory-of-constraints` (find the binding constraint) | `thinking-leverage-points` | the constraint + its measure |
| Sizing unknowns | `thinking-fermi-estimation` (decompose, bound each factor) | `thinking-bayesian` | range with stated factors |
| Model vs reality, metric trust | `thinking-map-territory` (what the model omits) | `thinking-circle-of-competence` | the gap + the reality check |
| Unclear which lens | `thinking-model-router` (Quick Router section only) | - | the chosen lens |


## 4. Stop and anti-bloat rules

- Stop a line when its root question is answered by a primary, corroborated or locally verified item; when two
  consecutive sources add nothing new; when its budget is spent; or when the next step needs a forbidden action.
- An open root question becomes a stated gap + the smallest closing check, not more searching.
- M0: no ledger, lens or Knowledge filter block; web only if one lookup settles it.
- Never restate lens text; no repeated rounds.

## 5. Handoff blocks (field lists; templates in `mode-playbooks.md`)

- All: `Mode:`, verdict or `RULING:`, band, artifact, findings, checks run, limits, next owner.
- M1-M4: `Budget:` line; `Knowledge filter` block (<= 6 lines) if run. M2: ledger summary. M3: dossier.
  M4: steel-man per side, ACH, ruling, flip condition.
- Learning: `lessons_used`, `lessons_contradicted`, `memory_proposals`, `skill_patch_proposals`.

## 6. Reference index (L2, read on demand)

| File | Read when |
|---|---|
| `references/question-bank.md` | step 3; domain questions; CoVe template |
| `references/source-grading.md` | step 6; any web search; untrusted content |
| `references/hypothesis-ledger.md` | steps 4, 7, 9; ACH; probability words |
| `references/critique-protocol.md` | step 8; M4 arbitration |
| `references/mode-playbooks.md` | output templates; M3 dossier |
| `references/lesson-cards.md` | step 10; any lesson card or patch proposal |
