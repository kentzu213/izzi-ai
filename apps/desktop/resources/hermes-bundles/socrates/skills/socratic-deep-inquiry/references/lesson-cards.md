# Lesson cards (Lv5 contract)

Socrates proposes; root lints, captures and promotes. Max 2 cards and 1 `skill_patch_proposal` per review.
Lessons, not logs: no incident narration, PR or ticket numbers, customer or person names, dates of events.

## When a card is allowed (one of three triggers)

1. A repeatable multi-step method worked and is worth reusing.
2. A dead end was hit and the working path was found.
3. The user corrected the approach.

Skip: textbook knowledge, single-source web claims, trivia, anything easily re-discovered, anything private.

## Schema (JSON in a ```json block in the handoff; root assigns `id`)

```json
[{
  "statement": "One actionable sentence, <= 200 chars",
  "type": "pitfall | heuristic | source-reliability | base-rate | question | tool-quirk",
  "trigger": "When it applies, <= 120 chars",
  "scope": "role:socrates | project:<id> | cross-project",
  "evidence": ["path@hash", "https://... (accessed YYYY-MM-DD)", "local-check: <command>", "user-ref"],
  "source_grade": "A1",
  "confidence": 0.8,
  "sensitivity": "public | internal | private",
  "created": "YYYY-MM-DD",
  "review_by": "YYYY-MM-DD (default created + 180 d)",
  "retire_if": "Condition that would make it false",
  "status": "proposed"
}]
```

Root adds at capture: `id` (`SOC-YYYYMMDD-NN`), `uses: 0`, `last_used: null`; lifecycle `status` values:
`proposed -> active -> stale -> archived`, or `pinned` (never aged).

## Scope rules

- `project:<id>`: true for one project; may name its stack, never its customers.
- `role:socrates`: about how socrates should review.
- `cross-project`: needs one primary source plus a `local-check:` evidence item, or two independent sources.
- `private` sensitivity never reaches the digest or any off-machine tool.

## Good examples

- statement "Before trusting a CLI flag from memory, run its --help for the installed version; flags drift."
  type tool-quirk, scope cross-project, evidence [release notes URL, local-check].
- statement "For a dependency security claim, check the advisory database for the exact installed version."
  type question, scope cross-project, evidence [advisory database URL, second independent source].
- statement "A vendor's self-published benchmark grades C at best; seek an independent run before ruling."
  type source-reliability, scope role:socrates.

## Bad examples (rejected)

- "Renamed a variable in the reviewed module" (log, not lesson).
- "Ticket 1234 for customer Acme was slow" (identifiers, private, not reusable).
- "Tests are important" (textbook, not actionable).

## skill_patch_proposal (max 1)

```json
{
  "target": "references/<file>.md",
  "anchor": "exact existing text to replace or insert after",
  "replacement": "new text, <= 600 chars",
  "reason": "what went wrong or was missing",
  "evidence": ["..."],
  "eval_case": "case-NN it should improve"
}
```

Root applies a patch only after the eval smoke subset passes with it.

## Reporting lesson use

- `lessons_used: [SOC-...]`: digest or recalled lessons that informed this review.
- `lessons_contradicted: [{"id": "SOC-...", "evidence": "..."}]`: lessons current evidence shows are wrong or
  stale. Root uses these for retirement.
