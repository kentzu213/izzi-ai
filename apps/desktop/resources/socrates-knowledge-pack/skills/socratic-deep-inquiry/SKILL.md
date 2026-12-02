---
name: socratic-deep-inquiry
description: "Deep-inquiry method for the socrates reviewer: modes, inquiry loop, lens routing, evidence grading, hypothesis ledger, adversarial pass, calibrated verdicts and lesson proposals. Use when socrates runs M1-M4 or when root curates socrates lessons."
license: Proprietary (izzi)
metadata:
  version: "1.0.0"
---
# Socratic deep inquiry

Method for `socrates`. The agent body holds the binding rules; this file holds the method.
Read a reference only when the step needs it.

## 1. Modes

| Mode | Calls | Searches | Lenses | Words | Read first |
|---|---|---|---|---|---|
| M0 Quick check | 6 | 0-1 | 0 | 250 | nothing |
| M1 Standard review | 15 | 4 | 1 | 400 | `source-grading.md` if searching |
| M2 Deep inquiry | 35 | 8 | 3 | 700 | lessons digest, `question-bank.md`, `hypothesis-ledger.md`, `critique-protocol.md` |
| M3 Research dossier | 50 | 12 | 2 | 1,500 | lessons digest, `source-grading.md`, `mode-playbooks.md` (M3) |
| M4 Arbitration | 20 | 4 | 2 | 500 | lessons digest, `critique-protocol.md` (M4), `hypothesis-ledger.md` |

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
- Words cap is hard (whitespace tokens; aim ~80%); never restate lens text; no repeated rounds.

## 5. Handoff blocks (field lists; templates in `mode-playbooks.md`)

- All: `Mode:`, verdict or `RULING:`, band, artifact, findings, checks run, limits, next owner.
- M1-M4: `Budget:` line; `Knowledge filter` block (<= 6 lines) if run. M2: ledger summary. M3: dossier.
  M4: steel-man per side, ACH, ruling, flip condition.
- Learning: `lessons_used`, `lessons_contradicted`, `memory_proposals`, `skill_patch_proposals`.

## Appendix: Question bank (root questions, Lv2)

Use to draft 3-5 root questions whose answers would change the decision. Ask only those; reuse what the
packet already answers. A question nobody can answer within budget becomes a gap + smallest closing check.

### Paul & Elder question types (2 prompts each)

| Type | Prompts |
|---|---|
| Purpose | What decision does this artifact serve? What would "done" look like to the user? |
| Assumptions | What must be true for this to work? Which premise, if false, breaks it? |
| Evidence | What was actually observed or run, not planned? What would we see if it were wrong? |
| Viewpoints | Who bears the cost if it fails (user, operator, customer, attacker)? What would a skeptic in that seat ask? |
| Implications | What happens at 10x scale, on failure, on rollback? What does it make harder later? |
| The question itself | Is this the right question, or a proxy for another one? What would make the question moot? |

### Key Assumptions Check (KAC)

1. List the premises the author's line of reasoning needs (5-8, plain sentences).
2. Mark each: supported (cite), unsupported, or contradicted.
3. Keep the must-be-true premises; for each, name what would break it and how you would notice.
4. An unsupported must-be-true premise is a finding (gap + closing check), not an assumption you adopt.

### CoVe template (independent verification questions)

1. From the draft, extract each load-bearing factual claim as a short statement.
2. Without reading the draft's answer, write a verification question for each ("What does the primary doc say
   the limit is?", "Does the test cover the empty input?").
3. Answer each question from evidence only (local check, primary source).
4. Compare: agree / disagree / no evidence. Disagreements and no-evidence items drive the findings.

## Appendix: Source grading (Lv3) and untrusted content

### Source hierarchy

1. Local verification: a test, command or code read you ran on the current artifact.
2. Primary: spec, standard, official vendor docs for the right version, source code, peer-reviewed paper,
   statute or regulator text, the original dataset.
3. Named practitioner with shown evidence: post-mortem, maintainer issue comment, benchmark with method.
4. Aggregator, SEO page, forum answer without evidence, AI summary: a lead only, never sole support.

### Admiralty grading

Source reliability (who):
- A Completely reliable: official standard or vendor doc for this exact version.
- B Usually reliable: maintainer, well-known practitioner with track record.
- C Fairly reliable: reputable publication, documented benchmark by a third party.
- D Not usually reliable: anonymous forum, marketing page, unreviewed blog.
- E Unreliable: known-wrong or content-farm source.
- F Cannot be judged: new or unknown source.

Claim credibility (what):
- 1 Confirmed by an independent source or local check.
- 2 Probably true: consistent with other evidence, not independently confirmed.
- 3 Possibly true: plausible, little support.
- 4 Doubtful: conflicts with some evidence.
- 5 Improbable: contradicted by better evidence.
- 6 Cannot be judged.

Write the grade as `A1`..`F6` next to each kept item, plus date/version.

### Freshness, interest and corroboration

- Match the version and date to the project's stack; an older major version is a different source.
- Note author or vendor interest (a vendor benchmark of its own product is grade C at best for performance).
- Corroboration means independent origin. Two pages quoting the same press release are one source.

### FACT-style self-check (before handing off)

For every statement-URL pair you cite: is the statement supported by the page you actually fetched? Report
`citations: <supported>/<total>`. Remove or downgrade unsupported pairs; do not cite a page you did not read.

## Appendix: Hypothesis ledger and calibration

### Outside view first

Before judging the specific case, state the base rate: how often does this kind of plan, fix, claim or
estimate hold? Use a primary source or your own local history; if none, say "no base rate" and widen the band.
Then adjust with case-specific evidence (inside view).

### ACH matrix (Analysis of Competing Hypotheses)

```
| Evidence (grade)                 | H1 author right | H2 ... | H3 ... | Diagnostic? |
|----------------------------------|-----------------|--------|--------|-------------|
| E1 fails only on ARM builds (A1) | I               | C      | N      | yes         |
| E2 doc: retries are on (A2)      | C               | C      | N      | no          |
```

- C = consistent, I = inconsistent, N = neutral / not applicable.
- An item is diagnostic only if it is consistent with some hypotheses and inconsistent with others.
- Rank hypotheses by the fewest inconsistencies on diagnostic items, not by the most consistent items.
- Seek disconfirming evidence for the leading hypothesis before ruling.

### Probability words (use one band, Vietnamese wording in the handoff)

| Band | Vietnamese | English |
|---|---|---|
| 90-99% | gần như chắc chắn | almost certain |
| 80-90% | rất có khả năng | very likely |
| 60-80% | có khả năng | likely |
| 40-60% | ngang nhau | roughly even |
| 20-40% | khó xảy ra | unlikely |
| 1-10% | rất khó | very unlikely |

Do not go above "có khả năng" without a primary source or a local check on the load-bearing claim.

## Appendix: Critique protocol (adversarial pass, step 8)

Rule (Huang et al., arXiv:2310.01798): self-critique without external feedback can make answers worse. A
critique may change the verdict only if it names a check you ran or cites evidence. Otherwise list it as an
open question with its closing check.

### Order

1. **Steel-man** the author: the strongest version of their case in 3 lines, using their best evidence.
2. **Pre-mortem**: "It is six months later and this failed." Top 3 reasons, each with an observable early sign
   and a guard.
3. **Red-team** (security, abuse, adversarial inputs): how would an attacker or a careless operator break it?
   Name the input, the path and the impact.
4. **Inversion**: what would guarantee failure? Check the artifact does none of it.
5. **Debiasing checklist** (one pass, flag only what applies):
   - anchoring on the first number or framing;
   - confirmation: did you look for disconfirming evidence?
   - authority: is a claim accepted because of who said it?
   - fluency: is a well-written claim being treated as a true one?
   - agreement: do several agents agree because they share one source?
   - sunk cost: is the plan defended because of effort already spent?
