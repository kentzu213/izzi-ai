# Izzi AI current state

Timestamp: 2026-12-05 (Asia/Ho_Chi_Minh)

## Canonical product

- Repository: `kentzu213/izzi-ai`
- Branch: `main`
- Latest `main` prerelease: `v1.14.0-beta.175` (`c36e7ac`, including `v1.14.0-beta.172` `837580a` `G2`–`G9` Ads hardening, `v1.14.0-beta.173` `274eceb` Founder Command Center, `v1.14.0-beta.174` `32557b6` CRM P3 scale search, and `v1.14.0-beta.175` `c36e7ac` / `b28c483` PR #105 Slice G2 Workflow Studio Phase 3b & Dynamic SSRF); workstation verified installed baseline prior to `ADS-04 Slice 1B`: `v1.14.0-beta.172` (`837580a`).
- Production backend (`https://api.izziapi.com`): live `izzi-api` `2.3.0` SHA `6eff5c267f978398223b189311a1fcafe3b32582` (`ADS-04 Slice 1A` read-only Meta AdSet & Ad/Creative drill-down endpoints, descending from `e0b3d6b`, `54c7e7c`, and `e497373`) with `/healthz/ready` `ok=true`, `supabase=ok`, `fixed_price_billing=ok`, `codex_lb=ok` (`ready`).
- Installed Windows app: `F:\IzziAI\Izzi\Izzi AI.exe` (`FileVersion=1.14.0-beta.172`, `app.asar=1.14.0-beta.172`, `openclaw.db` `PRAGMA integrity_check=ok`).
- Stable profile: `%APPDATA%\@openclaw\desktop`
- Windows installer remains unsigned because an EV/OV signing certificate is not yet configured (`[pending_user_approval]`).

## Goal state

- `MKT-00` through `MKT-04`: complete (`[done]`).
- `MKT-05` through `MKT-07`: pending external staging inputs and explicit user approval (`CUSTOMER_MARKETING_ACTION_GATE_EXECUTOR_ENABLED = false`).
- `MKT-08` (GitNexus): `gitnexus@1.6.9` CLI analysis works on isolated worktrees; host Antigravity MCP binary upgrade/restart pending (`42` vs `40` storage format).
- `ADS-00` through `ADS-03` + `G2`–`G9` hardening: complete (`[done]`) and verified live through `v1.14.0-beta.172`.
- Izzi OS Phases 1–5B (`v1.14.0-beta.158`–`v1.14.0-beta.165` & `v1.14.0-beta.169`), Google/YouTube Ads v26 Phase 1–2 + read-only SEO/GEO Hub Phases 2–3 (`v1.14.0-beta.166`, `v1.14.0-beta.170`), Sales/CRM Vietnamese fact-guard & scale search (`v1.14.0-beta.171`, `v1.14.0-beta.174`), and Founder Command Center (`v1.14.0-beta.173`): complete (`[done]`).
- `ADS-04` (`[in_progress]`): Slice 1A backend read-only Meta AdSet/Ad drill-down live (`6eff5c2`); Slice 1B Desktop Meta AdSet/Ad drill-down + opt-in Watchdog Telegram alert delivery in verification; Tier 1–2 attribution / Meta CAPI & Level 2 autopilot `[planned]`.
- Video/F5-TTS commercial production remains deferred.

## Operating mode

- Active collaboration mode is `conditional_mode` (`C:\Users\NgNghia213\.gemini\config\collaboration-mode.json`): T2/T3 technical and security-sensitive slices route through independent Claude Opus 5.5 (`claude-opus-5-5`, effort `high`, `fallback_used=false`) via the signed JCA queue and completion gate (`assert-gate`), plus `jca_verify`.
- ChatGPT web remains strictly opt-in (`user_requested_web: true`).

## Current Next Action

1. Release and live-verify `ADS-04 Slice 1B` (Desktop read-only Meta AdSet/Ad drill-down + opt-in Watchdog Telegram alerts + `v1.14.0-beta.172` R2 LOW follow-ups) on top of `v1.14.0-beta.175` (`c36e7ac`).
2. Next `ADS-04` slice: Tier 1–2 attribution (Pancake Inbox `ad_id` / `ctwa_clid`) + Meta CAPI / offline conversions sync.
3. Keep `MKT-05`–`MKT-07` external publishing disabled until explicit staging inputs and reviewer approval are provided.

---

## Historical 2026-08 Milestone Log (`v1.14.0-beta.57`–`v1.14.0-beta.64`)

## Released baseline

- Beta.57 shipped the bounded native Auto Post manifest import. Beta.58 narrowed
  optional Native Marketing connection errors. Beta.59 added scoped provider
  grants. Beta.60 added backend-owned account readiness and corrected workspace
  activation.
- Beta.61 restores Provider Vault through the Native Marketing workspace
  authority without moving resource, workflow, or canary-send execution off the
  fail-closed legacy bridge. Beta.62 adds the authenticated, fail-closed
  provider-route manifest and its bounded readiness UI. Beta.63 adds the
  staging-only, approval-gated `gpt-5.6-sol` model draft with bounded cost and
  provenance evidence. Beta.64 adds the deterministic core and packaged UI
  safety suite and runs it after Windows packaging and before signing.
- Release Desktop workflow
  [33122607322](https://github.com/kentzu213/izzi-ai/actions/runs/33122607322)
  completed successfully and published 12 assets; evidence:
  `gh release view v1.14.0-beta.64 --repo kentzu213/izzi-ai`.

## Production backend

- Backend PR [#25](https://github.com/kentzu213/izzi-backend/pull/25)
  merged and deployed the provider-route contract at
  `7c8821bd11f95433d170d8e25ffdd4a1edc676c9` while preserving the fail-closed
  Supabase public-key deployment preflight from PR #24.
- `GET /api/marketing/provider-routes` is authenticated and workspace-bound. It
  allows only `read`, `draft`, and `validate`, reports
  `externalExecution=blocked`, and exposes no provider executor or token.
- Public `Invoke-WebRequest` probes to `https://api.izziapi.com/healthz/live`,
  `/healthz/ready`, and `/version` returned HTTP 200 and the exact production SHA
  `7c8821bd11f95433d170d8e25ffdd4a1edc676c9`.

## NM-014 Provider Vault native authority

- Provider Vault resolves the uniquely bound Native Marketing workspace and
  uses that authority for credential summaries, operation summaries, health,
  revoke, canary readiness, and Telegram sandbox configuration.
- Multiple available workspaces without an unambiguous binding fail closed.
  Read-only authority resolution does not overwrite the Customer Marketing
  workspace record.
- Resource, workflow, canary-send, OAuth, publish, schedule, spend, customer
  import, bulk send, and every external provider action remain outside this
  authority slice.
- Implementation evidence is in
  `worklogs/2026-08-28-nm-014-provider-vault-native-authority.md`.

## NM-015 Provider routes

- The desktop main process parses `marketing-provider-routes.v1` fail-closed,
  revalidates the exact allowed/denied operation arrays, route IDs, provider
  ordering, adapter states, connection counts, tenant binding, and the blocked
  external-execution policy.
- IPC/preload expose no token, provider payload, local path, URL, or executor.
  The renderer displays 7/7 workflow readiness, the three allowed internal
  operations, four internal resources, and the external-action lock.
- Implementation and release evidence is in
  `worklogs/2026-08-28-nm-015-provider-routes.md`.

## NM-016 Model-backed draft

- The model-backed path is enabled only by the existing Customer Marketing
  staging profile. Normal agent chat still uses the `izzi-smart` route.
- The Marketing Director requests `gpt-5.6-sol` with high reasoning and no
  tools. One workspace credit is reserved before the call; a single ambiguous
  network retry reuses the exact payload and main-owned idempotency key.
- Exact draft JSON, requested/served model identity, usage totals, and evidence
  hashes are required. Any malformed output, missing provenance, route drift,
  or Brand Guardian rejection blocks the run while approval remains pending.
- Product PR [#16](https://github.com/kentzu213/izzi-ai/pull/16) and release PR
  [#17](https://github.com/kentzu213/izzi-ai/pull/17) passed Windows and macOS
  CI. Full implementation and release evidence is in
  `worklogs/2026-08-28-nm-016-model-backed-draft.md`.

## MKT-04 Packaged safety suite

- Product PR [#19](https://github.com/kentzu213/izzi-ai/pull/19) and release PR
  [#20](https://github.com/kentzu213/izzi-ai/pull/20) shipped the aggregate suite
  as `v1.14.0-beta.64`.
- Core coverage composes action gates, kill switch, spend cap, provider routes,
  workflow recovery, stable retry/idempotency, billing reconciliation, exact
  `gpt-5.6-sol` identity, disabled tools, provenance, and the pending-approval
  stop into one deterministic receipt.
- UI coverage loads the packaged renderer at 1280x900 and 390x844 while
  blocking fetch, HTTP/HTTPS, net, TLS, WebSocket, and renderer requests.
- Follow-up PR [#21](https://github.com/kentzu213/izzi-ai/pull/21) gives only the
  Electron-as-Node core subprocess a repository-bounded module path, clears it
  from the UI subprocess, and makes the runner work against an independently
  installed package. This test-orchestration patch does not change app bytes.
- Full evidence is in
  `worklogs/2026-08-28-mkt-04-packaged-safety-suite.md`.

## Verification evidence

- MKT-04 local verification passed all 1,734 desktop tests across 127 files,
  lint, build, the 4-check suite contract, the installed packaged suite, and a
  production dependency audit with no known vulnerability. Added-line
  credential scan returned zero matches.
- Release workflow
  [33122607322](https://github.com/kentzu213/izzi-ai/actions/runs/33122607322)
  passed Windows and macOS jobs. The Windows job ran the packaged safety suite
  after packaging and before signing policy enforcement.
- Desktop PR [#16](https://github.com/kentzu213/izzi-ai/pull/16) passed Windows
  and macOS CI in workflow
  [33116402078](https://github.com/kentzu213/izzi-ai/actions/runs/33116402078).
  Local verification passed lint, build, the 12-check staging launcher, and all
  1,730 desktop tests across 126 files; commands and receipts are recorded in
  `worklogs/2026-08-28-nm-016-model-backed-draft.md`.
- `pnpm audit --prod --audit-level high` reported no known vulnerabilities,
  while the added-line credential-pattern scan reported zero matches. GitNexus
  classified the aggregate chat/approval diff as critical, so the full suite,
  release CI, live canary, and packaged canary were all retained as gates.
- Backend PR [#25](https://github.com/kentzu213/izzi-backend/pull/25) passed CI,
  1,555 backend tests with 93 skipped, and a clean production dependency audit.

## Release and installed smoke

- Public prerelease:
  `https://github.com/kentzu213/izzi-ai/releases/tag/v1.14.0-beta.64`.
- Windows installer SHA-256:
  `214d421493b8f9010d383989ad1b7e85d9f61e5245dd631b335f418e9f647231`,
  verified by `Get-FileHash` against the GitHub asset digest.
- FileVersion and the in-app updater report `1.14.0-beta.64`; updater state
  is `idle` with no available newer version.
- Installed smoke through
  `F:\Ai Tools\Codex\Temp\izzi-ai-beta64-installed-smoke.cjs` retained
  authentication, found Native Marketing connected, and validated the provider
  route contract without invoking OAuth or a provider action.
- The smoke returned 7 providers, 4 route resources, 0 connected providers,
  `liveReady=false`, `externalExecution=blocked`, and
  `externalActionPerformed=false`; it found zero request, console, page, or
  horizontal-overflow errors at 1280x900 and 390x844.
- Screenshots:
  `F:\Ai Tools\Codex\Temp\izzi-ai-beta64-mkt04-desktop.png`
  and `F:\Ai Tools\Codex\Temp\izzi-ai-beta64-mkt04-compact.png`.
- The installed-package safety receipt at
  `F:\Ai Tools\Codex\Temp\izzi-ai-beta64-mkt04-packaged-safety-final\customer-marketing-packaged-safety-receipt.json`
  reports core/UI pass, two viewports, and zero console, load, renderer-process,
  network, secret, or external-action failures.
- The packaged model canary receipt at
  `F:\Ai Tools\Codex\Temp\mkt03-installed-canary-beta63-20260828-042806.json`
  records one quota reservation, one Sol-high call, pending approval, zero
  external marketing actions, and successful temporary-key revocation.

## Historical 2026-08 Operating Mode Note

- At the 2026-08-28 `v1.14.0-beta.64` checkpoint, `relaxed_mode` was temporarily active (superseded by active `conditional_mode` recorded at the top of this file).
- At that checkpoint, next action was preparing `MKT-05` staging inputs (which remains pending external inputs for Customer Marketing Room workflow publishing).
