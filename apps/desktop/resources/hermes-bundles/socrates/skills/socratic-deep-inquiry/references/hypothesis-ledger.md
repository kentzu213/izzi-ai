# Hypothesis ledger and calibration

## Outside view first

Before judging the specific case, state the base rate: how often does this kind of plan, fix, claim or
estimate hold? Use a primary source or your own local history; if none, say "no base rate" and widen the band.
Then adjust with case-specific evidence (inside view).

## ACH matrix (Analysis of Competing Hypotheses)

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

## Probability words (use one band, Vietnamese wording in the handoff)

| Band | Vietnamese | English |
|---|---|---|
| 90-99% | gần như chắc chắn | almost certain |
| 80-90% | rất có khả năng | very likely |
| 60-80% | có khả năng | likely |
| 40-60% | ngang nhau | roughly even |
| 20-40% | khó xảy ra | unlikely |
| 1-10% | rất khó | very unlikely |

Do not go above "có khả năng" without a primary source or a local check on the load-bearing claim.


## Prior and posterior

- Prior: from the base rate (words or band).
- Update only on diagnostic evidence; say which item moved it and in which direction.
- Posterior: one band + the reason in one line.

## Two-path consistency check (load-bearing judgments only)

1. Inside view: reason from the case's specifics to a band.
2. Outside view: reason from the reference class to a band.
3. If the bands differ by more than one row, report the disagreement, give the wider band, and name the check
   that would settle it. Do not average silently.

## "What would change my mind"

Every verdict ends with one line: the observation or source that would flip or downgrade it, and the smallest
check that would produce it. If nothing could change it, the claim is not empirical; say so.

## Ledger summary for the handoff (M2)

```
Giả thuyết: H1 (...), H2 (...)
Bằng chứng chẩn đoán: E1 (A1) -> loại H1; E3 (B2) -> ủng hộ H2
Hậu nghiệm: H2 có khả năng (60-80%); điều sẽ đổi kết luận: <observation> (kiểm tra: <check>)
```
