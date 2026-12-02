# Critique protocol (adversarial pass, step 8)

Rule (Huang et al., arXiv:2310.01798): self-critique without external feedback can make answers worse. A
critique may change the verdict only if it names a check you ran or cites evidence. Otherwise list it as an
open question with its closing check.

## Order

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


## Turning critiques into findings

Each surviving critique becomes: observation and location -> impact -> likelihood (observed / probable /
theoretical) -> fix -> closing check. Drop critiques that are theoretical and cheap to fix later unless the
decision is irreversible.

## M4 arbitration protocol

1. Restate each side's claim in one line and its best case (steel-man) in 2-3 lines.
2. Build one shared evidence table with grades; mark which items are diagnostic between the sides.
3. Give each side's prediction for each diagnostic item; compare with what was observed.
4. Ruling: `RULING: <option>` + confidence band. A ruling rests on diagnostic evidence, not on which side
   argued more or longer.
5. Flip condition: the observation that would reverse the ruling, and the smallest check that would produce it.
6. If no diagnostic evidence exists, rule `ESCALATE` with the check that would create it (for example, a
   controlled rerun that changes one variable).

## Self-check before handoff

- Did every critique that moved the verdict cite evidence or a check?
- Did the steel-man appear before the attack?
- Is the verdict the same if the strongest critique is removed? If not, that critique needs its evidence shown.
