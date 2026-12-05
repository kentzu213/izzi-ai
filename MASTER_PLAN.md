# Izzi AI Marketing Room - Master Task List

Status date: 2026-12-05 (Asia/Ho_Chi_Minh)

This file is the execution task list for the customer-facing Izzi AI Marketing Room. The older `CUSTOMER-AI-MARKETING-ROOM-PLAN.md` remains the historical product rubric; current delivery state, owners, dependencies, and evidence are maintained here.

## North Star

Give an IzziAPI customer one low-cost, approval-gated marketing workspace that can prepare, review, and safely distribute content across connected channels. Credentials remain behind main-process/backend boundaries, external actions stay fail-closed, and every completed milestone is tested, published, installed, and recorded.

## Operating Rules

- Antigravity / Codex owns orchestration, state, integration, independent verification, release, and user reporting.
- Claude Code (`claude-opus-5-5`, effort `high`, no silent fallback) is required for deep T2/T3 technical work and sensitive financial/security surfaces via the signed JCA completion gate unless the user explicitly authorizes `relaxed_mode` in the current turn.
- No ChatGPT web lane unless the user explicitly requests it in that task (`user_requested_web: true`).
- **Two distinct external-action boundaries (F3 governance rule):**
  - **Customer Marketing Room (`MKT-00`–`MKT-07`):** autonomous or workflow-driven publish, schedule, spend, bulk send, and destructive actions remain fail-closed (`CUSTOMER_MARKETING_ACTION_GATE_EXECUTOR_ENABLED = false` in `apps/desktop/src/main/customer-marketing/customer-marketing-action-gate.ts`) until `MKT-05`–`MKT-07` gates are met.
  - **Guarded Multi-Platform Ads Hub (`ADS-00`–`ADS-04`):** reversible-only campaign mutations (`pause_campaign`, `enable_campaign`, `update_daily_budget` on Meta/TikTok; plus 4 campaign-level Google/YouTube exclusion add/remove actions with `validateOnly` + 30-day Undo while Google budget/status mutations stay fail-closed locked; zero campaign deletion) are authorized ONLY through `apps/desktop/src/main/marketing/marketing-ads-service.ts` under Owner/Manager RBAC, Operator Kill Switch (checked pre-parse and post-confirm), single-flight main-process native Electron confirmation (`defaultId=0`/`cancelId=0`), single-step +30% client cap + server-enforced +30%/24h rolling provider-campaign cap, immutable audit ledger, and main-process-verified Undo (24h window for Meta/TikTok, 30-day window for Google exclusions). Background Watchdog and optimizer loops remain strictly read-only (`draft_only`), with optional Owner/Manager-only opt-in Zero-PII Telegram alert delivery (`apps/desktop/src/main/marketing/marketing-ads-telegram-notifier.ts`, encrypted via OS `safeStorage` per `(identityId, workspaceId)`, gated by the Operator Kill Switch, and zero mutation authority).
- Never run a real post, upload, spend, bulk send, or destructive external action in automated smoke tests; `pnpm --filter @openclaw/desktop run test:marketing-safety-core` must pass with `externalActionsPerformed = 0`, `externalNetworkAttempts = 0`, and `secretLeakCount = 0` across both the Marketing Room gate and `adsMutationSafety`.
- Finish each product milestone as a small public release: focused tests, full relevant checks, build, safety suite, GitHub release, SHA-512 installer verification, live workstation startup check, and evidence. Documentation-only reconciliation uses a reviewed PR and does not create a product release when application bytes are unchanged.
- Video/F5-TTS commercial production remains deferred. Local preview/runtime evidence is retained, but it is not a marketing launch dependency.

## Verified Baseline

### MKT-00 - Customer Marketing foundation [done]

- Tenant-safe Customer Marketing Room, typed IPC, onboarding, goals, approvals, AI Director boundary, capability registry, Brand Center, workflow API/bridge, quota and billing provenance, hard entitlement, retry recovery, local cross-device harness, renderer performance and ESLint gates are implemented and locally verified.
- Historical 2026-08 MKT-00 checkpoint: the 17-file Marketing migration bundle was deployed atomically from backend commit `f6cb454c7c8e34650807153ce828bcb155bf310f`, and at that checkpoint production ran backend merge commit `7c8821bd11f95433d170d8e25ffdd4a1edc676c9` (superseded by the current live production backend recorded in `ADS-01` and `ADS-03`).

### MKT-01 - Channel connection center [done]

- Public baseline: `v1.14.0-beta.52`, commit `5735952`.
- Marketing Channels now has the Auto Post master control, Facebook Test Page, YouTube Private, Telegram Sandbox, role guards, clear retry states, and redacted OAuth boundaries.
- Beta.53 UX correction: the first-run bridge state no longer calls `listAccounts()` before Auto Post is connected; the Home view links directly to the connection center; OAuth feedback and the reload action are visible above the fold; the provider vault heading is distinct.
- Current evidence: Claude technical audit/gate `izzi-ai-marketing-channel-ux-20260821`, connection contract `15/15`, room contract `16/16`, renderer typecheck, lint, and build pass. GitHub CI and Release Desktop passed; public release `v1.14.0-beta.53`, commit `ba57eac`, installer SHA-256 `4bf2b11d88d5913c1791ed5c884389a7f6858ac44c85c5ed0a56f777ece27d1c`, installed FileVersion `1.14.0-beta.53` at `F:\IzziAI\Izzi\Izzi AI.exe`, and packaged smoke opened `AI Marketing → Kênh → Trung tâm kết nối`. Full local suite `1576/1577` is blocked only by the local `better-sqlite3` Node ABI mismatch (`140` binary vs `137` runtime), unrelated to this renderer change; GitHub Desktop CI passed its full test job.
- Historical MKT-01/MKT-03 checkpoint baseline was `v1.14.0-beta.67` at desktop merge commit `7db596054627d4390e4477cc2102989b639edc29`.
- Current verified installed public Desktop baseline on workstation (verified 2026-12-05 via `F:\IzziAI\Izzi\Izzi AI.exe` FileVersion, `app.asar` `package.json`, SHA-512 installer match, and `PRAGMA integrity_check=ok`) is `v1.14.0-beta.172` at commit `837580a` (`G2`–`G9` Ads hardening & docs reconciliation), with `main` now at `v1.14.0-beta.175` (`c36e7ac`, including `v1.14.0-beta.173` `274eceb` Founder Command Center, `v1.14.0-beta.174` `32557b6` CRM P3 scale search, and `v1.14.0-beta.175` `c36e7ac` / `b28c483` PR #105 Slice G2 Workflow Studio Phase 3b & Dynamic SSRF).

## Ordered Backlog

### MKT-02 - Integration authority and provider routes [done]

Goal: make every provider connection usable by the future marketing workflow without creating a second token authority.

Scope:

- Audit and close the gap between existing local credential vault/Telegram sandbox/Auto Post OAuth and the backend integration contract.
- Define provider-scoped grants, expiry, revoke, health receipts, audit records, and renderer-safe summaries.
- Add only bounded real route contracts for campaign/content/assets/knowledge integration; no publish executor is enabled by this task.

Progress checkpoint:

- Public baseline `v1.14.0-beta.58` includes the bounded native Auto Post import and its renderer error-narrowing patch.
- Public release `v1.14.0-beta.59`, commit `dc30bd6`, adds encrypted credential envelope v2 with workspace/provider binding, explicit `validate` and `sandbox_execute` permissions, a maximum 90-day grant, exact-expiry fail-closed behavior, and a renderer-safe grant digest/summary.
- Legacy credential envelopes without a scoped grant are reported invalid and require an explicit reconnect; no credential is silently upgraded into a new authority.
- Health, revoke, and Telegram canary readiness now inherit the grant state. Credential bytes remain inside main, and publish/spend/bulk execution is unchanged.
- Implementation and local evidence are recorded in `worklogs/2026-08-27-nm-011-provider-grant-v2.md`.
- NM-012 production account readiness is released as `v1.14.0-beta.60`, desktop merge commit `8108610`. Workspace activation now follows the backend contract, and the Marketing UI reads backend-owned OAuth/account readiness without creating a second token authority.
- Production now runs backend merge commit `0c900b7d645b2bbb818f000c7c14f8cd2642a105`. Its release preflight fails closed when neither supported Supabase public key is usable, rejects placeholders and accidental service-role key reuse, and never prints credential bytes.
- Installed smoke retained authentication, opened the single `Izzi Marketing` Owner/Pro workspace, returned `backend_oauth` authority with zero connected accounts, and performed no external action. Evidence is recorded in `worklogs/2026-08-28-nm-012-production-account-readiness.md`.
- NM-014 is released as `v1.14.0-beta.61`, desktop merge commit `a44821c222019cd0fbb0d983e5868ec21d76b753`. Provider Vault now derives authority from the uniquely bound Native Marketing workspace for six bounded vault operations while resource, workflow, and canary-send paths stay on the legacy bridge and fail closed.
- Installed beta.61 smoke retained authentication, reported `Vault sẵn sàng`, synchronized credential/operation/readiness summaries, and performed no external action. Evidence is recorded in `worklogs/2026-08-28-nm-014-provider-vault-native-authority.md`.
- NM-015 backend PR `kentzu213/izzi-backend#25` is deployed at production commit `7c8821bd11f95433d170d8e25ffdd4a1edc676c9`. `GET /api/marketing/provider-routes` returns the workspace-bound `marketing-provider-routes.v1` manifest with only `read`, `draft`, and `validate`; publish, schedule, send, bulk, spend, integration writes, and contact writes remain denied.
- NM-015 desktop PR `kentzu213/izzi-ai#13` and release PR `#14` are published as `v1.14.0-beta.62`, merge commit `7a890e5a056928092227d709cd748f048c1a765d`. Electron independently validates the exact contract and exposes only bounded route identities, readiness counts, and fixed policy values through IPC.
- Installed beta.62 retained authentication, reported updater version `1.14.0-beta.62`, verified all 7 providers and 4 internal route resources, and recorded zero request, console, page, or overflow errors at 1280x900 and 390x844. `externalExecution` stayed `blocked` and `externalActionPerformed` stayed `false`. Evidence is recorded in `worklogs/2026-08-28-nm-015-provider-routes.md`.

Acceptance evidence:

- Focused vault, grant, revoke, health, audit, RLS/PostgREST boundary tests pass.
- Renderer receives no token, OAuth URL, backend secret, or filesystem path.
- Deterministic vault and authority tests cover configure -> health -> revoke -> audit with token bytes absent from renderer responses and logs. Installed smoke remains read-only and does not mutate a live provider account.
- Publish, spend, bulk send, and commercial render remain denied.

Dependencies: complete. The production schema, account-health foundation, deployment preflight, Provider Vault authority, and bounded authenticated provider-route contract are all released. External publishing remains out of scope.

### MKT-03 - Live model execution for the seven-day workflow [done]

Replace deterministic template-only drafts with approved, budgeted model execution behind the existing local feature flag. Preserve reviewer approval, per-run credit ceiling, tenant scope, retry idempotency, and fail-closed behavior.

Progress checkpoint:

- Product PR [#16](https://github.com/kentzu213/izzi-ai/pull/16) merged at `78f133a24ffbe587faa46e4b230a9ca34627e6d0`; release PR [#17](https://github.com/kentzu213/izzi-ai/pull/17) merged at `2930169bf77a425d5e630e5aebbd25302dc999c6` and published `v1.14.0-beta.63`.
- The existing Customer Marketing staging profile now requests exactly one `gpt-5.6-sol` draft with `reasoning_effort=high`, tools disabled, one-credit ceiling, a main-owned idempotency key, and at most one network retry with the same payload and key.
- Exact JSON schema, served-model identity, token usage, and approval evidence are validated fail-closed. Renderer IPC receives no model execution metadata or idempotency key.
- The packaged canary receipt at `F:\Ai Tools\Codex\Temp\mkt03-installed-canary-beta63-20260828-042806.json` records one quota reservation, one model call, `gpt-5.6-sol` requested and served, valid usage, pending reviewer approval, zero external marketing actions, and successful temporary-key revocation.
- Installed UI smoke evidence is stored at `F:\Ai Tools\Codex\Temp\izzi-ai-beta63-installed-smoke.json`; the updater reported `1.14.0-beta.63`, authentication was retained, the provider contract remained fail-closed, and desktop/mobile layouts had no captured request, console, page, or overflow error.

Acceptance: complete. Local and packaged staging create a model-backed draft, record bounded cost/provenance, preserve retry idempotency, stop at pending approval, and never perform an external action.

Dependencies: complete. MKT-02 integration authority and IzziAPI model health were verified before release.

Follow-up integration closure:

- Backend PR [#29](https://github.com/kentzu213/izzi-backend/pull/29) merged at `85507592d2311746449ad82a5d930d3f89831b60`. Quota v3 receipts now return the server-derived billing owner used by generation without accepting billing identity from the client.
- Desktop PR [#26](https://github.com/kentzu213/izzi-ai/pull/26) merged at `7db596054627d4390e4477cc2102989b639edc29`. Native Provider Vault checks now use the selected runtime profile authority; HTTP loopback remains allowed only for the explicit local staging profile.
- Public prerelease `v1.14.0-beta.67` contains 12 verified assets. Windows installer SHA-256 is `1cea41ddcede4af0ddb41d3471dff35cfa00fdd8faf8961b210ef24b44e9984c`.
- Final packaged staging generated seven distinct drafts with one synthetic provider call, charged once, linked all 10 quota events to the server-derived billing owner, persisted connector health across restart, recorded zero runtime errors, and performed zero external actions.
- Historical 2026-09 MKT-03 note: at that checkpoint backend production was not updated by `v1.14.0-beta.67` and MKT-05 staging deployment remained separate (later backend production deploys for the Ads lane are recorded in `ADS-01` and `ADS-03`; MKT-05 staging for Customer Marketing Room workflow publishing remains pending external staging inputs).

### MKT-04 - End-to-end safety gate suite [done]

Build the packaged-staging suite for publish/spend/bulk gates, integrations, billing reconciliation, recovery, console/network health, and Internal Marketing Room regression.

Progress checkpoint:

- Product PR [#19](https://github.com/kentzu213/izzi-ai/pull/19) merged at `38e7be0747e04f5aede63e349d47b5f002e3ecb2`; release PR [#20](https://github.com/kentzu213/izzi-ai/pull/20) merged at `315c105b047ed816c1bd91e1bdc386cc09b712c4` and published `v1.14.0-beta.64` with 12 assets.
- The deterministic core covers publish, spend, bulk, destructive, kill-switch, spend-cap, provider-route, retry, idempotency, recovery, billing reconciliation, `gpt-5.6-sol` identity, disabled tools, provenance, and the pending-approval stop.
- The packaged renderer smoke blocks fetch, HTTP/HTTPS, net, TLS, WebSocket, and renderer requests, then validates the real `app.asar` at 1280x900 and 390x844. Release workflow [33122607322](https://github.com/kentzu213/izzi-ai/actions/runs/33122607322) ran the suite after Windows packaging and before signing policy enforcement.
- Installed beta.64 smoke retained authentication, reported updater version `1.14.0-beta.64`, validated all 7 workflow-ready providers, preserved `externalExecution=blocked`, and found zero request, console, page, or horizontal-overflow errors.
- The final installed-package receipt at `F:\Ai Tools\Codex\Temp\izzi-ai-beta64-mkt04-packaged-safety-final\customer-marketing-packaged-safety-receipt.json` reports core/UI pass, two viewports, zero console/load/process/network/secret errors, and zero external actions.
- Follow-up PR [#21](https://github.com/kentzu213/izzi-ai/pull/21) makes the safety runner portable when the installed package is outside the repository. It changes test orchestration only, so it does not create new application bytes or a second product release.

Acceptance: complete. The suite emits deterministic pass/fail receipts, leaks no synthetic secret, performs no network or external marketing action, runs before signing in release CI, and passes against the installed beta.64 package.

Dependencies: complete. MKT-02 and MKT-03 are released and covered by the aggregate suite.

### MKT-05 - Staging deployment, security review, and reviewer approval [pending_external]

Deploy the future workflow/model-execution feature gate to a disposable staging environment using the lowest-cost approved host. Record host allowlist, secrets ownership, rollback, migration digest, security review, and reviewer sign-off. The earlier NM-012 production schema/account-readiness cutover does not authorize model execution or publishing.

Dependencies: MKT-04. Requires staging credentials, hosting choice, and reviewer approval; no production cutover is implied.

### MKT-06 - Remote cross-device proof and remote workflow enablement [pending_external]

Run the existing two-device proof against the deployed staging target, then enable the reviewed remote migration for authenticated workflow/model execution and verify revision conflicts, roles, quota, and approval persistence.

Dependencies: MKT-05.

### MKT-07 - First bounded sandbox external smoke [pending_user_approval]

Only after MKT-06, run one explicitly approved sandbox action: Facebook Test Page, YouTube Private, or Telegram Sandbox. Record exact scope, idempotency key, receipt, rollback, and spend `0 VND`.

Dependencies: MKT-02 through MKT-06. This task never becomes an unattended autopost loop by default.

### MKT-08 - Persistent GitNexus/CodeGraph operations [planned]

Restore persistent MCP/index health for the active worktree, retain CLI/shell fallback, and add a small health receipt. Current state (2026-12-05): `gitnexus@1.6.9` CLI indexes clean worktrees cleanly (`e370691`: `19287` nodes, `48121` edges, `300` flows via `gitnexus analyze` and `gitnexus impact --repo`), whereas the host Antigravity MCP server binary reads LadybugDB storage version 40 against CLI version 42 until the host MCP binary is upgraded/restarted. This improves developer throughput but does not block customer marketing milestones.

## Guarded Multi-Platform Ads Hub Lane (`ADS-00`–`ADS-04`)

Separate, explicitly bounded governance track for the customer-facing Ads Hub (`apps/desktop/src/renderer/pages/CustomerAdsHubPanel.tsx`, `apps/desktop/src/main/marketing/marketing-ads-service.ts`, `apps/desktop/src/shared/marketing-ads-optimizer.ts`). Autonomous optimization remains strictly `draft_only`; every real-money campaign change requires explicit Owner/Manager confirmation through the main-process native dialog and backend immutable audit ledger.

### ADS-00 - Multi-platform read-only Ads reporting, CRM attribution & Pancake POS economics [done]

- Connects Meta Ads (Graph v22.0), Google & YouTube Ads (v26), and TikTok Ads (v1.3) behind backend AES-256-GCM OAuth token vaults; normalizes multi-currency spend to VND and reconciles non-PII CRM phone leads and deposits.
- Deterministic 5-layer optimizer (`apps/desktop/src/shared/marketing-ads-optimizer.ts`), whole-shop Pancake POS Blended MER/POAS sync (`apps/desktop/src/main/marketing/marketing-ads-optimizer-service.ts`), and read-only OS Watchdog scheduler (`apps/desktop/src/main/marketing/marketing-ads-watchdog.ts`).

### ADS-01 - Guarded human-approved campaign mutations & provider-scoped backend ledger [done]

- Reversible-only mutation set (`pause_campaign`, `enable_campaign`, `update_daily_budget`; zero campaign deletion) with server-enforced rolling +30%/24h budget cap, main-process + backend Undo verification (24h window for Meta/TikTok; 30-day window for Google exclusions), optimistic concurrency checks, and append-only `public.marketing_ads_mutation_audits` ledger.
- Production `api.izziapi.com` verified live on 2026-12-05 (`GET /healthz/ready`: `ok=true`, `supabase=ok`, `fixed_price_billing=ok`, `codex_lb=ok`, `GET /version`: live `izzi-backend` SHA `6eff5c267f978398223b189311a1fcafe3b32582`, descending from `e0b3d6b` / `54c7e7c` / `e497373` / `6cd42e5` / `01593b0` / `0fd7a06`) with both `20261204` Supabase migrations applied (`idx_mkt_ads_mut_audits_provider_campaign_24h`, `uq_mkt_ads_mut_audits_one_pending_per_provider_campaign`, RLS enabled, and all 3 immutability/no-delete/no-truncate triggers active).

### ADS-02 - P0 Desktop Ads hardening, Kill Switch, native confirmation & COD maturity gate [done]

- Shipped as public prerelease `v1.14.0-beta.163` (`cdc5899dd61ceb0677b9521230b79e128cdf05e7`) after independent Claude Opus 5.5 R3 review (`agy-ads-dot1-hardening-r3-20261204`, `verdict=pass`, `fallback_used=false`) and `assert-gate`.
- Closed Socrates findings F1–F2, F5–F9, F11–F14, plus Claude R1/R2 findings (`R2-H1`, `R2-L1`, `R2-L2`): strict messaging KPI classification, multi-provider campaign/selection preservation, fail-closed Operator Kill Switch (pre-parse + post-confirm), single-flight native Electron confirmation dialog (`apps/desktop/src/main/index.ts`), shared `isPancakeReturnRateMature` gate (`codMaturityDays` window + `>= 85%` settled COD orders across both live POAS and `applyToEconomics`), and SHA-256 Watchdog alert deduplication.
- Verified with 8/8 Ads & Marketing Vitest files (`84` tests passing via `pnpm --filter @openclaw/desktop exec vitest run`), `tsc --noEmit`, `build`, `pnpm test:renderer-budget`, `pnpm --filter @openclaw/desktop run test:marketing-safety-core`, `pnpm lint`, GitHub `Release Desktop` (`12` assets), SHA-512 installer check, and live workstation startup on `F:\IzziAI\Izzi\Izzi AI.exe`.

### ADS-03 - Governance closure (F3), safety receipt expansion & Meta ad set signal (`R2-M1`) [done]

- Backend slice (`izzi-backend` commit `e497373`, Claude Opus 5.5 review `agy-ads-dot3a-be-optgoal-20261205`, `verdict=pass`, `assert-gate` passed) deployed live to `api.izziapi.com` on 2026-12-05, exposing sanitized Meta ad set `optimizationGoal` and `destinationType` on `GET /api/marketing/ads/overview` with zero extra Graph API calls.
- Desktop slice shipped as public prerelease `v1.14.0-beta.164` (`eab8e55`) after independent Claude Opus 5.5 R2 review (`agy-ads-dot3b-desktop-r2-20261205`, `verdict=pass`, `fallback_used=false`), `assert-gate`, GitHub `Desktop CI` & `Release Desktop` (`12` assets), SHA-512 installer verification, live workstation install on `F:\IzziAI\Izzi\Izzi AI.exe`, and `jca_verify` (`ok=true`).
- Extends `apps/desktop/scripts/customer-marketing-packaged-safety-harness.cjs` (`test:marketing-safety-core`) and `apps/desktop/src/main/customer-marketing/customer-marketing-packaged-safety-suite.contract.test.ts` with `checks.adsMutationSafety` (`adsSafetyVersion: 'ads-03.v1'`), verifying fail-closed rejection of `delete_campaign`, >30% budget increases, `editor` RBAC, omitted or cancelled native confirmation, and hermetic pre-/post-confirm Operator Kill Switch engagement (`confirmCallsPre = 0`, `confirmCallsPostConfirm = 1`, `clientDispatchCalls = 0`, `externalActionsPerformed = 0`).
- Preserves sanitized Meta ad set `optimizationGoal` and `destinationType` end-to-end across `apps/desktop/src/main/marketing/marketing-ads-client.ts`, `apps/desktop/src/main/marketing/marketing-ads-optimizer-service.ts`, `apps/desktop/src/main/marketing/marketing-ads-watchdog.ts`, and `apps/desktop/src/shared/marketing-ads-optimizer.ts` using a strict messaging allowlist whenever ad set metadata is present (`R2-M1`), validates Pancake snapshots before persisting while dropping malformed legacy snapshots without resetting workspace config, deduplicates COD maturity notes, and aligns the live 80% return-rate clamp with `applyToEconomics`.

- Post-review hygiene (`LOW-1`–`LOW-5` & R2 INFO #1 storage-write ordering) plus CRM `searchCrm` IPC contract test alignment shipped in public prerelease `v1.14.0-beta.168` (`e370691`, Claude Opus 5.5 review `agy-ads-low-hygiene-20261205` `verdict=pass`, `Desktop CI` run `47472789801` & `Release Desktop` run `47472794936` with `12` assets, SHA-512 verified and installed live on `F:\IzziAI\Izzi\Izzi AI.exe`).
- `G2`–`G9` Ads defense-in-depth hardening (`ads-04.v1` safety receipt covering Google exclusion 4-action + Kill Switch matrix, cache invalidation on mutation, Watchdog unconverted-currency `spendVnd=null`, `revertsAuditId` validation) shipped in public prerelease `v1.14.0-beta.172` (`837580a`, Claude Opus 5.5 R2 review `agy-ads-hardening-g2g9-r2-20261205` `verdict=pass`, `Desktop CI` run `47491547031` & `Release Desktop` run `47491551311` with `12` assets, SHA-512 verified and installed live on `F:\IzziAI\Izzi\Izzi AI.exe`).

### ADS-04 - Phase 2/3 Ads expansion backlog [in_progress]

- **Slice 1A (Backend — `[done]` & live on `api.izziapi.com`):** Read-only Meta AdSet & Ad/Creative drill-down endpoints (`GET /api/marketing/ads/meta/adsets`, `GET /api/marketing/ads/meta/ads`) with workspace-scoped ad-account Graph edges, strict Meta CDN HTTPS thumbnail allowlist (`fbcdn.net`, `cdninstagram.com`, `fbsbx.com`), Zero-PII targeting summary, 5-minute drill-down cache + miss budget, and zero Supabase migrations. Deployed live from `izzi-backend` commit `6eff5c267f978398223b189311a1fcafe3b32582` after independent Claude Opus 5.5 R2 review (`agy-ads04-be-meta-drilldown-r2-20261205`, `verdict=pass`, `SECURITY GATE: PASS`, `Socrates verdict: ACCEPT-WITH-CONDITIONS`, `assert-gate` passed).
- **Slice 1B (Desktop — `[in_progress]` in current slice):** Read-only Meta AdSet & Ad/Creative drill-down UI (`apps/desktop/src/renderer/pages/AdsMetaDrilldownPanel.tsx` mounted in `apps/desktop/src/renderer/pages/CustomerAdsHubPanel.tsx`), opt-in Zero-PII Watchdog Telegram Alert Delivery (`apps/desktop/src/main/marketing/marketing-ads-telegram-notifier.ts` using OS `safeStorage` partitioned by `(identityId, workspaceId)`, Operator Kill Switch enforcement, and 10-minute anti-spam cooldown), and closure of all `v1.14.0-beta.172` R2 LOW/INFO follow-ups.
- **Remaining ADS-04 backlog (`[planned]`):** Live TikTok mutation & Google exclusion E2E soak, Tier 1–2 attribution (Pancake Inbox `ad_id` / `ctwa_clid`) + Meta CAPI / offline conversions sync, and Level 2 guardrailed autopilot (only after Level 1 soak).

## Shipped Cross-Cutting Platform Tracks (Izzi OS Phases 1–5 & SEO/GEO Hub)

- **Izzi OS Phases 1–5B (`v1.14.0-beta.158`–`v1.14.0-beta.165` & `v1.14.0-beta.169`, commits `ff3e749`, `9b7fe0e`, `50a9a1f`, `afaea40`, `abb7fb7`, `548aaad`, `27b3b1b`) [done]:** `AgentRoleRegistry`, `WorkKernel` + integer `BudgetLedger` + startup idempotent legacy `budget_entry` migration, `HarnessRouter`, downgrade-only `SocratesVerificationGate`, `UnifiedActionGate` (2-phase HMAC + native confirm), `SsrfGuard`, `WorkflowEngine` + `WorkflowStudio` (4 built-in templates), append-only double-entry VND `ManagementLedger`, Zero-PII `DepartmentEventBus` live producers, cross-session taint-across-memory guard, WCAG 2.1 polish, and `apps/desktop/src/main/agent/final-roadmap-eval.test.ts` conformance + 13-vector red-team suite.
- **Google/YouTube Ads v26 Phase 1–2 & Read-Only SEO/GEO Hub Phase 2–3 (`v1.14.0-beta.166` & `v1.14.0-beta.170`, commits `5758400`, `92f9a63`, `docs/adr/20261204-google-ads-channel-type-and-seo-geo-split.md`) [done]:** Google Ads API v26 Search Terms / Keywords / Placements / Paid x Organic drilldowns, 4 guarded campaign-level exclusion mutations (`validateOnly` + 1-click Undo; budget/status locked), dedicated read-only `CustomerSeoGeoHubPanel`, and Phase 3 zero-cost GEO Prompt Portfolio history/delta/gap-brief.
- **Ads Offline Cache / Workspace Pin & Server CRM Search (`v1.14.0-beta.167` / `v1.14.0-beta.168`, commits `6fec355`, `e370691`) [done]:** identity+workspace-partitioned 24h Ads offline cache, `expectedWorkspaceId` config save pin, and encrypted server-side CRM search.

## Release Gate Per Task

1. Read current repo state and task-specific instructions.
2. For Claude-routed T2/T3 work, obtain the current Claude Opus 5.5 receipt (`fallback_used = false`) and pass the completion gate (`assert-gate`); for Antigravity/Codex-local or authorized `relaxed_mode`, record the route and verify independently.
3. Implement only the bounded task scope.
4. Run focused tests, full relevant tests, lint/build, `test:marketing-safety-core`, `node tools/socrates-tier1.mjs --changed`, and packaged smoke when the task touches the desktop.
5. Update this task list and an evidence note.
6. Commit, push, tag a prerelease, wait for the GitHub release workflow, verify SHA-512 asset digests, install/open the release, run `jca_verify`, and report the exact version.

## Current Next Action

Complete verification, independent Claude Opus 5.5 (`Socrates + Reviewer`) audit, release, and workstation install for `ADS-04 Slice 1B` (Desktop read-only Meta AdSet/Ad drill-down + opt-in Watchdog Telegram alerts + `v1.14.0-beta.172` R2 LOW closure) on top of `v1.14.0-beta.175` (`c36e7ac`), then prioritize Tier 1–2 attribution (Pancake Inbox `ad_id` / `ctwa_clid`) + Meta CAPI / offline conversions sync. Separately, keep Customer Marketing Room `MKT-05`–`MKT-07` publish/bulk-send execution disabled pending explicit staging deployment inputs and reviewer approval.
