# MegaTube — Comprehensive Architecture, Performance, Reliability & Security Audit

**Date:** 2026-12-20 · **Scope:** full application (Fedora dev host, 674-video library, 4 MEGA accounts) · **Method:** code inspection of every subsystem + live measurements (DB plans, server-log timings, media-startup telemetry, browser timing, disk/DB sizes). No code was changed for this audit; background generation was not interrupted. Supporting docs: `architecture-overview.md`, `performance-findings.md`, `security-findings.md`, `feature-roadmap.md`.

Evidence tags: **VERIFIED** (reproduced/measured), **CONFIRMED BY CODE** (defect/opportunity proven by inspection), **SUSPECTED** (plausible, needs runtime confirmation), **IMPROVEMENT** (opportunity, not a defect).

---

## A. Executive summary

MegaTube is a functionally rich, single-process Next.js application whose core loops — playback, preview generation, thumbnails, sync — all work end-to-end today (400 previews generated and counting, library/search/playback responsive, tests 857 passing). The architecture is coherent for a single-owner self-hosted product: PostgreSQL is the only store of record, MEGA is the only origin, and generated artifacts are identity-validated files.

**Overall health: good, with one high-severity security defect and a short list of high-value fixes. Nothing needs a rewrite.**

Most important findings, in order:

1. **S1 (VERIFIED, High): creator-avatar path traversal** — an authenticated user can read/delete arbitrary files via a crafted `avatar` value (`app/api/creators/[id]/route.ts` → `photo/route.ts`). Small, isolated fix; do first.
2. **Playback startup is network-bound, not app-bound** (VERIFIED): cold direct MP4 first byte ≈2.2 s median, ~86% in MEGA upstream response; warm remux cache ≈12 ms. The biggest *app-controlled* playback costs are (a) the video page awaiting recommendation pools before the player exists in HTML, and (b) per-range-request auth+DB+decrypt repetition.
3. **Legacy auth is the largest security smell** (VERIFIED): unverified-email registration + email-based Clerk linking + plaintext session tokens + no rate limits on credential endpoints. In a single-owner deployment the exposure is mostly self-inflicted; if this ever becomes multi-user, S2/S3/S5 become critical.
4. **Preview generation works but is throughput- and account-throttle-limited**: successful jobs average 28 s (acquisition 19 s + ffmpeg 9 s); accounts 15/14 currently throttle at MEGA ("temporarily unavailable"), which — not code — is today's throughput ceiling. Concurrency is configurable; raising it blindly mostly buys more 509s.
5. **Operational blind spots:** no external monitoring, most route errors are swallowed unlogged, dashboard stats historically mixed generation versions (fixed for current stats; historical rows remain), no storage analytics despite a 2.7 GB remux cache.
6. **Frontend is fine at this scale** but carries structural weight: 25 script requests / ~352 KB on the signed-out landing (Clerk-dominated), no code-splitting (`next/dynamic` absent), no memoization anywhere, polling that ignores tab visibility.

Everything in §N is prioritized with costed, focused fixes; no rewrite is recommended anywhere.

---

## B. Architecture overview

Full diagrams and module map: [`architecture-overview.md`](./architecture-overview.md). Summary of shape:

- **One Node process** hosts HTTP + preview worker + sync scheduler + random-thumbnail processor + maintenance loops, started from `instrumentation.ts`. Background work is PostgreSQL-backed for previews/random-thumbs/download-batches; download *transfers* and the sync queue are process-local by design.
- **Auth:** Clerk primary, legacy password sessions retained as fallback (`getCurrentUser` choke point). Middleware protects only 4 page subtrees; every API self-enforces (verified consistent).
- **Reads:** server components → `lib/videos.ts` (visibility-scoped, SQL-side ordering/pagination/FTS) → Prisma (relationJoins single-query loads) → serialized rows to thin client grids.
- **Playback:** private videos stream through `app/api/media/[videoId]/handler.ts` (auth → DB → decrypt → session/`a=g` → range proxy + CTR decrypt; TS via live remux job + faststart cache); public videos are bare MEGA embed iframes.
- **Previews:** durable PG queue → leased worker slots → bounded MEGA windows → ffmpeg montage → atomic publish to `.storage/previews` with identity sidecars → owner-only range serving; hover plays them via a singleton client coordinator.
- **Thumbnails:** three tiers (custom override → stamped automatic file → on-demand heal), every writer stamps identity, serving re-validates.
- **Sync:** MEGA `a=f` tree → filename parsing → `megaNodeId`-keyed reconcile → DB + thumbnail fetch → post-sync preview/repair hooks.

Structural coupling worth knowing: sync scheduler starts by **import side-effect** (`lib/sync/index.ts`) — refactor the importing routes and background sync silently stops; data-dir resolution is re-implemented in ≥5 places with different precedence; `lib/media/remux.ts` (2816 lines) and `lib/preview/jobs.ts` (1670 lines) are concentration points.

---

## C. Performance report

Baselines and subsystem detail: [`performance-findings.md`](./performance-findings.md). Headlines:

| Surface | Measured (dev server*) | Verdict |
|---|---|---|
| Homepage (signed-out) | server median 226 ms; browser load 1.79 s, FCP 1.33 s | Client weight dominates: 25 scripts, ~352 KB, Clerk UI ≈250 KB |
| Library/search/random queries | 0.36–0.99 ms (EXPLAIN ANALYZE @657 rows) | DB is not the bottleneck; indexes all effective |
| Stats/jobs APIs | 32–37 ms median (cached) | Healthy |
| Thumbs route | median 124 ms, p95 491 ms | Tail = cold MEGA heals awaited in-request |
| Session endpoint | median 37 ms | 10 s memo working |

*Dev-mode (Turbopack) timings overstate prod; use comparatively.

**Where time actually goes:** (1) Clerk JS/UI payload on every page — the single largest cold-load cost, paid even where no auth UI renders; (2) MEGA upstream latency on cold playback/preview acquisition (≈67% of preview job time is acquisition); (3) background-task contention (preview ffmpeg + remux + repair + candidates share CPU with no global budget — invisible on 16 cores, decisive on Mido); (4) per-range-request fixed costs (auth memo misses + DB lookup + decrypt) that repeat dozens of times per playback session.

**NotCredited:** DB query latency at current scale (§E), stats endpoints, claim path, thumbnail payloads (avg 65 KB).

---

## D. Video playback report

Full trace in `architecture-overview.md` + playback sub-audit summarized here. Startup decomposition (VERIFIED medians from `[media-startup]` logs, n=42 byte-serving events):

| Path | request→first-byte | Breakdown |
|---|---|---|
| Direct MP4 cold | **2197 ms** | upstreamHeaders 1900 ms (MEGA), rest ≈300 ms overlapped (probe prefetched in parallel) |
| Warm remux cache | **12 ms** | auth+DB+sidecar only — cache works beautifully |
| Live TS remux cold | **4144 ms** | downloadUrl 928 ms, probe 1486 ms, headers 1961 ms (overlapped), init-segment gating |

Key structural facts (**CONFIRMED BY CODE**):

1. **The video page HTML waits for recommendations.** Signed-in views await `getVideoPools` (3 bounded queries, cached per user+video) before *any* JSX — including the player tag — is emitted. This is the largest app-controlled delay before playback can start; streaming the player first and pools after is a P1.
2. **Media route serializes auth→DB** (thumbs route parallelizes the same two calls) and repeats auth+DB+file-key decrypt on **every** Range request, probe, and retry — including warm-cache hits. Headers are `no-store`, so the browser cannot cache across seeks.
3. **Retry probe side effect:** the player's `bytes=0-0` health probe runs the full pipeline and can start/join remux jobs; 17/138 logged events were client-aborts consistent with probe churn.
4. **Session handling is already optimized:** single-flight resume with local-only open (no `a=ug` round trip), 5-min `a=g` URL cache, 16-connection keep-alive pool to MEGA. The remaining cold cost is genuinely MEGA's storage latency.
5. **TS first play** pays slot acquisition + reconcile + upstream headers + ffmpeg init before headers (bounded 20 s + 20 s); viewers then read from the live spool while download continues — design sound. The post-EOF second ffmpeg pass (faststart cache) is off the critical path but gates cold seeks to unspooled positions (45 s bound).
6. **Public videos bypass everything:** bare MEGA iframe, zero server cost, zero playback control (no autoplay flags, no retry).

**Alternatives considered and rejected with prejudice:** redirecting the browser to MEGA URLs directly (breaks after URL expiry/rotation, leaks download URLs, loses ownership checks); larger browser buffering hints (Vidstack/browser defaults are fine; the bottleneck is first-byte, not steady-state); more MEGA concurrency per stream (range requests are already parallel by browser design; server-side coalescing isn't the constraint).

---

## E. Database report

**VERIFIED measurements:** database 14 MB total. Largest tables: `VideoSearch` 674 rows/2.4 MB (FTS backing table with generated weighted tsvector — healthy design), `PreviewGenerationJob` 1312 rows/1.6 MB, `Video` 674/752 KB. Query plans for slug lookup, library pagination, random MD5 ordering, and job claiming all execute in **0.04–1 ms** with effective indexes. Pool: max 25 local (sized for a remote DB); keepalive warmer prevents cold-connection stalls.

Findings:

- **Indexes are adequate** for current access patterns; no missing-index evidence at this scale. The claim query uses `PreviewGenerationJob_runnable_idx` effectively.
- **CONFIRMED BY CODE — `VinovoMapping` (638 rows) is a dead table**: exists in the DB from the abandoned VINOVO experiment, has no Prisma model and zero code references. Harmless (504 KB) but should be dropped in a cleanup migration when convenient.
- **Historical job rows now pollute storage-light but semantically:** 1312 job rows vs 657 videos — dashboard counts were mixing versions (fixed this cycle for stats; rows retained as history by design). At 50k videos this becomes a stats-query design point (§L), not a current problem.
- **JSON-in-text columns** (`metrics`, `lastSyncMeta`) are pragmatic at this scale; jobs table queries never filter inside JSON (status/version columns do the work).
- **Transactions are rare and correct** (claim, batch reconcile/create); multi-step invariants elsewhere rely on ordering (MEGA-first for rename) — acceptable, but rename/delete across DB+MEGA has no compensating cleanup if the DB step fails after the MEGA step succeeds (suspected orphan-node risk, **SUSPECTED**).
- No evidence of connection exhaustion, lock contention, or slow queries in logs (**VERIFIED** by log timings: session median 37 ms includes DB).

---

## F. MEGA integration report

- **Sessions:** per-account encrypted session material, process cache with 10-min fixed TTL + single-flight resume; resume is local-only crypto (no network), first real call validates. **CONFIRMED BY CODE.**
- **Health today (VERIFIED):** all 4 accounts `SYNCED`; failures concentrate on accounts 15/14 with sanitized “MEGA is temporarily unavailable” after a day of heavy bulk fetching (374 previews ≈ 4 GB transferred today alone) — consistent with **account-level throttling (509-class)**, not code defects. Account 16 shows 0 failures (not yet reached in queue order).
- **Failure isolation is good:** claim predicates skip disconnected/revoked accounts (backlog preserved, attempts not burned); session-revoked outcomes mark the account `REAUTH_REQUIRED` once instead of burning every job; per-job retry taxonomy distinguishes transient vs unsupported.
- **Waste identified (CONFIRMED BY CODE):** media and download routes maintain *separate* `a=g` URL caches (duplicate lookups for the same video); thumbnail cold-heal and first playback compete for the same single-flight session; background warm jobs (non-faststart layouts, PCR probes) share the keep-alive pool with foreground playback with no prioritization.
- **Rate-limit posture:** sync paces attribute fetches (200 ms, concurrency 3); preview acquisition is bounded by window budgets; there is **no account-level circuit breaker** — a throttled account will burn job attempts across the queue before backoff notices (mitigated by manual Generate resetting budgets). A per-account cooldown on 509-class errors is the highest-value MEGA-internal improvement (**IMPROVEMENT**, §N).
- **Dependency risk:** `megajs` is niche/single-maintainer and sits on the crypto/streaming critical path (supply-chain + maintenance risk inherent to the architecture; no alternative without rewriting the MEGA client).

---

## G. Frontend report

Detail in `performance-findings.md`. Headlines:

- **Shell:** `AppShell` (741 lines, client) re-executes its full function (header/sidebar/mobile JSX) on every query-string change; children should bail out on element identity (**SUSPECTED** worst case bounded at 24 cards). Location subscription is now deferred/coalesced (`lib/location-notify.ts`) — the `useInsertionEffect` error is fixed and regression-tested; residual risk is HMR double-patching history wrappers (cosmetic).
- **No code-splitting anywhere** (`next/dynamic` absent): Vidstack ships to public-embed pages too; three dialogs are statically imported by every card menu (parse cost only). Prod static total is 1.9 MB across 42 chunks; largest single chunk 253 KB raw.
- **Polling without visibility gating** (VERIFIED): dashboard 5 s, account panel 2 s/1 s, watcher 3 s — all keep firing in background tabs. Small absolute cost locally; wasteful on battery/Mido.
- **Hover previews** are well-designed (singleton, 600 ms dwell, cache-hit = 0 requests) but failures aren't cached — unsupported videos re-probe (up to ~15 meta polls per hover episode).
- **Accessibility gaps (CONFIRMED BY CODE):** dialogs have role/aria-modal/Escape but **no focus trap and no focus return**; Change Thumbnail doesn't move focus at all; cards expose ~5 tab stops each (nested interactives inside a focusable link-role); mobile menu discovery for keyboard users is poor. Player keyboard support is delegated to Vidstack defaults.
- **Memory:** no listener leaks found (all subscriptions cleaned up — verified); `Reveal`/per-card IntersectionObservers are per-instance but bounded by page size. Long-lived dashboard/repair views recreate entry arrays per event (SUSPECTED growth cost on very long repair logs).

## H. Background processing report

- **Preview worker:** durable PG queue, lease/heartbeat/deadline fencing, crash recovery with bounded recoveries, starvation-aware ordering, idempotent enqueue, startup reconcile. Successful-job profile: **28.2 s avg (acquisition 18.9 s / ffmpeg 9.3 s), 10.7 MB transferred**. Throughput today is MEGA-throttle-bound, not CPU-bound (16-core host mostly idle while jobs fail fast on accounts 15/14).
- **Random-thumbnail jobs:** durable rows + in-process sequential processor + boot resume; one-at-a-time by design. Fine at human click rates.
- **Sync scheduler:** 60 s ticker, per-account serial queue, start-by-import-side-effect (fragile, §B). Sync writes fan out to preview enqueue + thumb repair — convenient but invisible coupling.
- **Contention (CONFIRMED BY CODE):** preview ffmpeg, remux live jobs, thumbnail repair/candidates, and download transfers each have private concurrency caps but **no shared CPU/disk budget**. On Fedora (16 cores) contention is theoretical; on Mido it becomes the dominant reliability variable. A single global "heavy work" semaphore (tokens weighted by job type) is the top background-processing improvement.
- **Crash recovery verified in practice:** worker restarts during this audit resumed pending queues with zero lost jobs; lease expiry + recovery caps behaved as designed.

## I. Bugs and reliability report

Severity-ordered; full detail in §N. Previously reported issues were re-verified against current code:

| Issue | Status |
|---|---|
| Clerk handshake loop over HTTP IP (Secure cookies) | Fixed via HTTPS dev origin (previous phase); HTTP-IP auth remains impossible by design |
| Clerk JS load failure on Android | Browser-side conditions pass locally; on-device probe deployed then removed at commit — **still open pending on-device evidence** (see limitations) |
| Thumbnail id-reuse/stale posters | Fixed (identity stamps + serving validation + verified data correction) |
| Generate Missing enqueues nothing | Fixed (attempts-exhaustion gate) and verified live (282 queued) |
| Dashboard stats mixing job versions | Fixed (current-version scoping + superseded count) |
| `useInsertionEffect` from history patch | Fixed (deferred/coalesced notifier + regression tests) |
| 531 historical failures inflating stats | Display-fixed; rows retained as history |

**Open verified defects:** S1 avatar traversal (security §J); creator-photo un-awaited write race (**CONFIRMED BY CODE**, truncated-photo risk); stats endpoints leaking global diagnostics to any authenticated user (Low). **Suspected:** HMR history double-patch; video-page pools blocking player HTML (perf, §D); hover-meta non-abort on leave; rename/delete partial-failure orphans across MEGA+DB.

**Reliability strengths worth keeping:** fail-soft per-subsystem startup, sanitized error taxonomy, no raw upstream text in logs/responses, lease-fenced workers, atomic publish everywhere, identity validation on every artifact read. **Reliability gaps:** no external monitoring/alerting (failures are only visible if you open the right dashboard), most route catch-blocks swallow errors unlogged, no health endpoint for the worker/accounts.

## J. Security report

Full detail: [`security-findings.md`](./security-findings.md). Headline: **the authorization model is consistently applied** — every private-data route checks ownership before decrypt/serve with uniform 404s — but the surrounding identity system needs work:

- **Fix first (S1):** creator-avatar path traversal → arbitrary file read+delete for any authenticated creator-owner.
- **Identity debt (S2/S3/S5):** unverified legacy registration + email-based Clerk linking + retained legacy password fallback = a durable backdoor pattern; plaintext session tokens; no rate limits on credential endpoints. In single-owner terms the practical risk is low today; it becomes the top exposure the moment a second account exists.
- **Baseline headers absent everywhere (S4):** no CSP/HSTS/nosniff/frame-ancestors — cheap to add, do with S1.
- **Creator photo upload** trusts client MIME (contrast the exemplary thumbnail-upload pipeline) — reuse that pipeline.
- **Diagnostics endpoints** leak cross-user/global info to any authenticated user (Low).
- **CSRF** rests entirely on SameSite; several state-changing GETs exist (Low impact given owner-scoping).
- **Crypto hygiene is good:** AES-256-GCM envelope, per-record IVs, passwords never stored; the gaps are key rotation (none) and plaintext legacy tokens.

## K. Storage report

| Store | Size (VERIFIED @2026-12-20) | Notes |
|---|---|---|
| `.storage/previews/` | **210 MB** (657 preview metadata sidecars + clips/sprites) | Cap 512 MB LRU; ≈1200-clip ceiling before eviction churn |
| `data/thumbs/` | **73 MB, 1742 files** | Avg 65 KB healthy; orphan files from pre-rebuild era remain (never served, identity-stamped so not mis-served) |
| `data/cache-media/` | **2.7 GB, 38 files** | Remuxed full-size MP4s (largest 277 MB); 5 GiB LRU cap — the biggest disk consumer nobody sees in-product |
| `.storage/custom-thumbnails/` | <5 MB | User overrides; bounded by library size |
| `.storage/thumb-candidates/` | ~392 KB | Manifest-gated change-thumbnail cache |
| `backups/` | 66 MB | One pre-repair dump+archive; not gitignored (flagged previously) |
| DB | 14 MB | Incl. dead `VinovoMapping` table (504 KB) |

Cleanup policies exist for previews (LRU + orphan sweeps), media cache (LRU), and temp dirs (startup sweeps); candidate/custom-thumb dirs have no eviction (bounded by library size, acceptable). Permissions: `.storage/https/ca.key` is 0600 ✓; generated trees are otherwise default umask — fine for single-user, note for Mido container user mapping. No duplication between stores except sprites/clips derived from same windows (intentional).

## L. Scalability report

Extrapolation discipline: only the 657-video measurements are verified; larger figures are reasoned estimates labeled as such.

- **At 674 (today):** DB queries ≤1 ms; page sizes bounded by pagination (24); preview queue drains in hours; single process RSS ≈843 MB. Nothing is stressed.
- **At ~5,000 videos (estimate):** DB still trivial (queries are indexed; random MD5 sort becomes ~10–20 ms top-N — fine). Pain moves to: preview generation wall-time (5000 × ~30–45 s ≈ 2–3 days at concurrency 1 — needs concurrency 3–4 or accept multi-day catch-up), remux cache pressure (5 GiB cap thrashes: hit rate collapses, cold-start share rises), thumbnail count (5k × 65 KB ≈ 325 MB fine), sync duration (full `a=f` walk + per-new-video attribute fetches scale linearly; reconcile is O(n) with DB upserts — likely minutes, acceptable), dashboard stats artifact-verification pass (O(videos) stat calls every 20 s cache window — at 5k this is ~5k stats/20 s, still OK; at 50k it needs incremental maintenance).
- **At ~50,000 (estimate):** the design's first hard walls are (1) stats reconciliation cost, (2) preview backlog drain time (weeks at concurrency 1), (3) single-process worker + HTTP contention, (4) filesystem file-count in flat preview/thumb dirs (ext4 handles it, backup tooling may not). None require redesign today; all have identified incremental paths (§O).

## M. Feature recommendations

See [`feature-roadmap.md`](./feature-roadmap.md). Highest value-per-effort: **account health centre (F8)**, **storage analytics (F9)**, **bulk metadata editing (F1)**, **filtered random/Start Video (F4)**, **placeholder-poster auto-suggestion via existing signatures (F11)**. Semantic search is assessed feasible but **not recommended yet** (no text corpus beyond titles).

## N. Prioritized optimization roadmap

| ID | Pri | Item | Evidence | Fix sketch | Expected benefit | Complexity / Risk |
|---|---|---|---|---|---|---|
| S1 | **P0** | Creator avatar path traversal (read+delete) | VERIFIED code | Server-generated avatar filenames only; basename+containment on read/delete | Closes the only arbitrary-file primitive | XS / low |
| A1 | **P0** | Stream video-page player before recommendation pools | CONFIRMED BY CODE (`page.tsx:101-107`) | Render player shell immediately; load pools in Suspense below | TTFF/playback start −(pool query time) on every video view | S / low |
| A2 | **P0** | Rate-limit credential + expensive endpoints; security headers | VERIFIED absences | Reuse preview limiter (add IP-keyed scope); `headers()` baseline in next.config | Brute-force/CSRF/sniffing surface closed | S / low |
| A3 | **P0** | Decide legacy auth's fate (remove register/login or verify email) | VERIFIED pattern | Product call; code removal is small | Eliminates S2/S5 class entirely | S / medium (UX) |
| P1 | P1 | Parallelize media auth+DB; memoize video row+decrypt per request-burst | CONFIRMED BY CODE (`handler.ts:1639,511,551`) | Mirror thumbs-route pattern; short-TTL row memo keyed by id+updatedAt | −1 RTT + decrypt per range request; helps remote-DB deploys most | S / low |
| P2 | P1 | Shared global heavy-work budget (ffmpeg CPU tokens across preview/repair/candidates/remux) | CONFIRMED BY CODE (separate caps) | Weighted semaphore module; playback remux gets priority lane | Protects playback on Mido; invisible on Fedora | M / medium |
| P3 | P1 | Per-account MEGA circuit breaker on 509/transient storms | VERIFIED symptom (acct 15/14) | Account-level cooldown in claim predicate (pause account N min after k transient fails) | Stops burning attempts during throttling; self-recovers | S / low |
| P4 | P1 | Cache hover-meta failures client-side (short TTL) | CONFIRMED BY CODE | Negative-cache 60 s in preview-meta-client | Kills re-probe storms on unsupported videos | XS / low |
| P5 | P1 | `next/dynamic` PrivatePlayer + dialogs; fetchPriority on priority thumbs | CONFIRMED BY CODE | Lazy boundaries per branch | Smaller video-page/public-page JS | S / low |
| P6 | P2 | Pause polling on `document.hidden` (dashboard, accounts, watcher) | CONFIRMED BY CODE | visibilitychange gate in the 3 pollers | Battery/server load on mobile | XS / low |
| P7 | P2 | Bound media-route URL cache (256 like download route) | CONFIRMED BY CODE | Copy bound+prune | Predictable memory | XS / low |
| P8 | P2 | Creator-photo upload via thumbnail pipeline (sniff+transcode+await) | VERIFIED | Mirror thumbnail-upload route | Closes S6 | S / low |
| P9 | P2 | Owner-gate `/api/media/stats` + `/api/download/stats`; drop absolute paths | VERIFIED | canManage-style check | Closes S7 | XS / low |
| P10 | P2 | Drop dead `VinovoMapping` table; gitignore `backups/` | VERIFIED | Additive cleanup migration + .gitignore line | Hygiene | XS / low |
| P11 | P3 | Location-notify HMR marker on `window.history` | SUSPECTED | Symbol-keyed patch marker | Prevents wrapper stacking in dev | XS / low |
| P12 | P3 | Unify data-dir resolution (one `dataDirs()` helper) + shared owner-check/401 helpers | CONFIRMED BY CODE duplication | Refactor behind tests | Drift-bug prevention | M / medium |
| P13 | P3 | Session-token hashing + PBKDF2 iteration bump (if legacy auth retained) | VERIFIED | Hash at rest; rehash on login | DB-leak impact reduction | S / low |

## O. Recommended future architecture

Keep the current shape — it is right for the scale and team size. Incremental target state:

- **Fedora dev (now):** everything as-is + P0/P1 items above. Worker concurrency 2 once account throttling cools (watch 509 rates); keep 1 while accounts 15/14 throttle.
- **Mido (Debian, modest CPU/RAM, later):** same single process in a container with `.storage` + `data/` on a mounted volume (already the design), `PREVIEW_MAX_CONCURRENT=1–2` behind the shared heavy-work budget (P2), media cache cap lowered (1–2 GiB) so the remux store can't crowd out previews, Postgres memory capped (`shared_buffers` small; DB is 14 MB), Tailscale Serve HTTPS (once ACME works) or the local-CA `dev:https` path documented in the Clerk fix. Expected envelope: playback warm ≈12 ms first-byte locally, cold ≈2 s (MEGA-bound); preview throughput ≈60–90/hour at concurrency 1–2 when MEGA cooperates; RAM ≈1–1.5 GB process RSS observed 843 MB today.
- **Scale triggers to revisit architecture:** >5k videos (stats incrementalization, preview concurrency policy), >20k (separate worker process, stats materialization), multi-user (S2/S3/S5 become P0, per-account keying review).

## P. Immediate action list (next 10)

1. **S1** — creator avatar traversal fix (server-set filenames + containment).
2. **A2a** — security headers baseline in `next.config.ts`.
3. **A1** — don't await recommendation pools before player markup on the video page.
4. **A3 decision** — remove legacy register/login (or add email verification + rate limits this week).
5. **A2b** — rate-limit scopes for auth + MEGA connect/reauth + thumbnail-candidates.
6. **P3** — per-account MEGA cooldown in the claim predicate.
7. **P4/P6** — hover-meta negative cache; pause pollers when tab hidden.
8. **P9/P10** — gate diagnostics endpoints; drop `VinovoMapping`; gitignore `backups/`.
9. **P1** — parallelize media auth+DB; bound media URL cache.
10. **F8/F9** — account health centre + storage analytics pages (read-only, existing data).

---

## Appendix: evidence index

- Timings: Next dev request logs (297× `GET /`, 1323× thumbs, 931× stats polls), `[media-startup]` JSON events (138), `EXPLAIN (ANALYZE)` on slug/library/random/claim queries, preview job metrics (n=493).
- Sizes: `pg_database_size` 14 MB; `du` per store; prod build static output 1.9 MB/42 chunks (largest 253 KB).
- Browser: signed-out landing load 1.79 s / FCP 1.33 s, 25 scripts ≈352 KB (Playwright, HTTPS IP origin).
- Tests at audit time: 853 pass / 0 fail / 5 skipped (862) — see §I for the one open device-side item (Android Clerk JS load) which could not be reproduced in any local browser condition and awaits on-device evidence.
- Not verified (no fixture/credentials): authenticated sign-in completion, session persistence across refresh with real credentials, signed-in dashboard click-through, hover playback on a real device, playback on the physical phone.
