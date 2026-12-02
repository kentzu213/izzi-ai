# Question bank (root questions, Lv2)

Use to draft 3-5 root questions whose answers would change the decision. Ask only those; reuse what the
packet already answers. A question nobody can answer within budget becomes a gap + smallest closing check.

## Paul & Elder question types (2 prompts each)

| Type | Prompts |
|---|---|
| Purpose | What decision does this artifact serve? What would "done" look like to the user? |
| Assumptions | What must be true for this to work? Which premise, if false, breaks it? |
| Evidence | What was actually observed or run, not planned? What would we see if it were wrong? |
| Viewpoints | Who bears the cost if it fails (user, operator, customer, attacker)? What would a skeptic in that seat ask? |
| Implications | What happens at 10x scale, on failure, on rollback? What does it make harder later? |
| The question itself | Is this the right question, or a proxy for another one? What would make the question moot? |

## Key Assumptions Check (KAC)

1. List the premises the author's line of reasoning needs (5-8, plain sentences).
2. Mark each: supported (cite), unsupported, or contradicted.
3. Keep the must-be-true premises; for each, name what would break it and how you would notice.
4. An unsupported must-be-true premise is a finding (gap + closing check), not an assumption you adopt.

## CoVe template (independent verification questions)

1. From the draft, extract each load-bearing factual claim as a short statement.
2. Without reading the draft's answer, write a verification question for each ("What does the primary doc say
   the limit is?", "Does the test cover the empty input?").
3. Answer each question from evidence only (local check, primary source).
4. Compare: agree / disagree / no evidence. Disagreements and no-evidence items drive the findings.


## Domain banks (pick 1-2 per root question)

### Code and behavior
- Which input class is not covered by the tests shown (empty, max, unicode, concurrent, malformed)?
- Does the test exercise the changed path, or only a mock of it?
- What is the blast radius: callers, data written, public contract?
- What is the rollback, and was it tried?
- Does the claimed fix address the cause or the symptom?

### Architecture and data
- What are the consistency, durability and concurrency guarantees, and where are they documented?
- What is the failure mode of each dependency (timeout, partial write, network partition)?
- Which decision is one-way (schema, data format, public API) and which is cheap to change?
- What is the migration path for existing data, and is it reversible?
- Where does ownership of each piece of state live?

### Business and growth claims
- What is the primary source of each number, its date, scope and method?
- Is the metric a proxy? What would make it move without the outcome moving?
- What is the base rate for this kind of plan or market claim?
- Who benefits if the claim is believed (vendor, author)?
- What is the smallest test that would show the claim is wrong (interview, pilot, A/B)?

### Content and research
- Is each factual claim supported by the cited page (claim-URL pair check)?
- Is the source primary, current and relevant to this audience and jurisdiction?
- What is missing that a knowledgeable reader would expect (counter-evidence, limitations)?
- Are rights, provenance and privacy clear for every quoted or reused item?

### Operations and security
- What is the impact if this runs against the wrong account, tenant or environment?
- How is it observed (logs, metrics, alerts), and who is paged?
- What input crosses a trust boundary, and where is it validated?
- What secret or permission does it need, and is that the least privilege?
- Is the operation idempotent and recoverable?

### Agent and memory systems
- Which capability is asserted but not verified as callable in the live runtime?
- Who owns writes, promotion and deletion; can a child write by accident?
- What is the scope (project, role, cross-project) and can it leak across owners?
- How does stale or injected memory get detected and retired?
- What leaves the machine, and is the payload minimized and masked?
- Memory review checklist: exact project/role scope, source freshness, candidate/conflict exclusion, promotion
  authority, owner isolation, remote disclosure, projection consistency, round-trip retrieval.

## Perspective sweep (STORM-style)

For M2/M3, list 3-4 stakeholder or expert perspectives relevant to the decision (for example: maintainer,
operator on call, end user, attacker, regulator, finance). Draft one question per perspective, keep the ones
that could change the verdict, and merge duplicates.
