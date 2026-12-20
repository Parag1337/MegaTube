# MegaTube — Independent Preview System Audit

**Project:** `~/Projects/Project_Mega`
**Branch:** `main` (ahead of `origin/main` by 12 commits)
**Commit audited:** `eb34c85` (merge: consolidate Phase 3-4 performance and Phase 5.1 previews into main)
**Working tree:** modified (`app/account/page.tsx`, `app/account/settings/page.tsx`, `components/HistoryList.tsx`, `components/PreviewManagement.tsx`, `components/SavedLibrary.tsx`, `components/VideoCard.tsx`); one untracked doc (`docs/PHASE-5-1-INDEPENDENT-AUDIT.md`) preserved.
**Audit date:** 2026-11-12
**Auditor:** Kilo (independent technical audit)
**Scope:** Read-only w.r.t. production application code. No code modified. No production DB touched. No commits pushed.

---

## Executive verdict

**CONDITIONALLY READY**

The preview system's core is genuinely well-engineered and, where I could verify it empirically, correct. The multi-scene montage produces valid H.264 output with distributed scenes, the PostgreSQL queue is race-safe (including across separate processes), and cache eviction never deletes an active stream. No security vulnerability, data-loss path, or corruption vector was confirmed.

However, important **validation gaps** prevent an unqualified "Production Ready" verdict:
- MEGA acquisition was **not tested end-to-end** (no MEGA credentials available; production credentials were not used, per audit rules). The decryption/range code looks sound but could not be measured against real MEGA bytes.
- Browser E2E tests were **not run** (the app is Clerk-gated and no test session token is available; physical touch devices are unavailable). Desktop/mobile behavior was verified by code inspection only.
- Production-scale benchmarking (400–1,000 videos) was **not run**; only a 10-video encode benchmark (~3.5 s/video, concurrency 1) was performed.

The system should not be declared production-ready until those gaps are closed or explicitly accepted as limitations.

---

## 1. Architecture & lifecycle

### Dependencies
| Component | Technology | Role |
|---|---|---|
| Queue store | PostgreSQL (`PreviewGenerationJob` table) | Durable backlog, `FOR UPDATE SKIP LOCKED` claiming |
| Artifact store | Local disk (`data/previews/`) | Hover clips (`.preview.mp4`), sprites (`.sprite.jpg`), sidecars (`.json`) |
| Warm media cache | Local disk (`data/cache-media/`) | Remuxed MP4/TS prefix (0 MEGA bytes) |
| Source | MEGA (megajs) + AES-CTR decryption | Range-requested ciphertext windows |
| Encoding | ffmpeg 8.1.3 (libopenh264) | Montage/sprite encoding |
| Sessions | megajs + encrypted session storage | MEGA download URLs |
| Scheduling | In-process `setInterval` worker loop | One worker loop per Next.js Node process |

### Lifecycle (verified in code)
```
MEGA sync commits Video rows
        |
        v
enqueueSyncPreviewJobs / hover meta / admin generate
        |  (idempotent via idempotency key)
        v
PreviewGenerationJob row (pending) in PostgreSQL
        |
        v
Worker loop: recoverExpiredPreviewLeases -> claimNextPreviewJob
        |  (FOR UPDATE SKIP LOCKED, lease + claimCount)
        v
beginPreviewGenerationAttempt (increments attempts, fenced by claimCount)
        |
        v
generateHoverForWorker:
  planMontage (scene positions) ->
  resolveMontageSources (warm cache -> local TS -> MEGA TS/MP4 sparse) ->
  probeSceneSample (brightness + duplicate gate) ->
  encodeMontage (H.264, silent, faststart) ->
  validateMontageFile ->
  assertPreviewJobOwnership (fence before publish) ->
  atomic rename + writeSidecarAtomic
        |
        v
completePreviewJob (completed) / failPreviewJob (terminal/retry)
        |
        v
Meta endpoint serves sidecar + clip (Range/ETag, refcounted against eviction)
        |
        v
VideoCard hover (desktop) / IntersectionObserver dwell (mobile)
        |
        v
PreviewVideo (muted, loop, at-most-one via preview-manager)
```

### Missing/inconsistent transitions (none confirmed critical)
- The worker increments `claimCount` on claim and `attempts` only when real generation begins — a claim-then-crash never consumes the generation budget. This is correct.
- Publication is gated by `assertPreviewJobOwnership`, so a stale worker cannot overwrite a newer artifact. Confirmed empirically.
- A completed job whose artifact vanished (ephemeral restart) is detected by the meta endpoint (`artifactValid: false`) and requeued. Correct.

---

## 2. Preview generation correctness (section 4)

### 2.1 Multi-scene montage — CONFIRMED WORKING

I invoked the **actual** `encodeMontage` (`lib/preview/ffmpeg.ts`) and `planMontage` (`lib/preview/segment.ts`) against a synthetic 30 s source with five visibly distinct 6 s sections (red/green/blue/yellow/purple) and probed the real output.

| Requirement | Measured | Status |
|---|---|---|
| Total duration ~5–10 s | 6.04 s | PASS |
| ~5 scenes, 1–2 s each | 5 scenes × 1.2 s | PASS |
| Distributed across timeline | scenes at 3 / 9 / 15 / 21 / 27 s | PASS |
| Codec H.264 | h264 | PASS |
| Max resolution 360p | 640×360 | PASS |
| No audio | 0 audio streams | PASS |
| Pixel format | yuv420p | PASS |
| Frame rate ≤ 24 | 24/1 (never up-converted) | PASS |
| MP4 faststart | faststart | PASS |
| File size | ~8 KB | PASS |
| Corruption | none; decodes cleanly | PASS |
| Scene order/content | red, green, blue, yellow, purple in order | PASS |

**Note on a prior report:** A previous independent audit claimed `encodeMontage` places `-ss`/`-t` before `-i` and truncates output to ~1.2 s. I could **not reproduce** that with correct usage (a single source file). The 1.2 s result only occurred when I (erroneously) sought beyond the bounds of separate 6 s section files. With the real single-source usage, output is 6.04 s with all five scenes. The placement is not ideal for frame accuracy (see 2.2) but is not a truncation bug.

### 2.2 Scene-selection quality (observations, not defects)
- `planMontage` places scenes at 10%–90% of duration (never in the first 2% / intro zone). Not overrepresented at opening or ending.
- Scenes are mutually separated by a guard (`perScene * 0.35`) — not too close.
- Brightness gate (`PREVIEW_BRIGHTNESS_MIN = 12`, ≥2/3 of 3 sampled frames) rejects black frames.
- Duplicate rejection via 8×8 luminance signature (distance < 2.5) plus `sceneAlternatives` (small offsets within the acquired window, no extra MEGA fetch).
- Short videos (≤2 s) reduce to one scene that fits the source. Long videos use fewer/shorter scenes bounded by duration.
- Unknown-duration sources use a bounded [10, 30, 50, 70, 90] s ladder flagged `estimated`; no invented bitrate-based duration.

**Observation (P3):** Scene inputs use ffmpeg **input seeking** (`-ss` before `-i`), which is keyframe-aligned, not frame-accurate. A scene target may begin at the previous keyframe, pulling up to one GOP of preceding content into a 1.2 s scene. For preview thumbnails this is usually acceptable, but it can slightly blur scene boundaries. A frame-accurate alternative (`-ss` after `-i` or the `trim` filter) would cost more CPU. Not a defect; a quality trade-off.

### 2.3 Source acquisition (not MEGA-tested)
Paths, cheapest first: warm media cache (0 bytes) → local TS prefix (0 bytes) → MEGA TS window (752-byte aligned) → MEGA MP4 sparse (moov + window, 16-byte aligned, CTR keystream positioned by absolute offset).

- `byteWindowFor` sizes windows from estimated bitrate, clamped [2 MB floor, per-window cap]. `mergeByteWindows` merges nearby scenes into fewer range requests. Total clamped to `PREVIEW_MONTAGE_SOURCE_BUDGET_BYTES` (48 MB) and `PREVIEW_MONTAGE_MAX_RANGES` (6).
- MP4 moov located via `findMoovInChunk` (head or tail), `mvhd` parsed for duration. TS unknown-duration honestly reports `ts-unknown` (no invented bitrate guess) — correct.
- AES-CTR decryption uses absolute offset as keystream start (plaintext maps 1:1 to source offsets). 752-byte TS alignment satisfies both the 188-byte TS grid and 16-byte CTR.
- No media held in Node memory; streams through bounded temp files; work dirs removed in `finally`; orphan sweep at startup (>10 min old).

**MEGA bytes transferred: NOT MEASURED.** No MEGA credentials available and production credentials were not used. Per audit rules I do not invent transfer metrics. The code paths are bounded and reuse head/tail bytes between the duration probe and acquisition (readOrFetchRange), which is good.

---

## 3. Queue reliability & concurrency (section 5) — CONFIRMED ROBUST

I wrote and ran race-condition tests against an isolated PostgreSQL database using the **actual** `lib/preview/jobs.ts` functions:

| Test | Result |
|---|---|
| Duplicate enqueue (idempotency key) | Converges to one job; second is a no-op |
| Two workers claiming same job | `FOR UPDATE SKIP LOCKED` — exactly one claims |
| Worker crash after claim (lease expiry) | `recoverExpiredPreviewLeases` returns job to pending; `lockedBy` cleared; `recoveryCount` incremented; exponential backoff |
| Stale worker completion after re-claim | Blocked — `completePreviewJob`/`assertPreviewJobOwnership` require matching `workerId` + `claimCount` + valid lease |
| Real owner completes | Marks `completed` with artifact bytes + metrics |
| Bulk enqueue re-run | Idempotent (enqueues 0 the second time) |
| Retry terminal jobs (admin) | Failed jobs returned to pending, attempts reset |

### Multi-process (separate Node processes)
Started Worker A (claims + holds lease) and Worker B (attempts same job) as two separate `tsx` processes sharing PostgreSQL. Worker B correctly received `null` (skip-locked) while A held the lock. **`FOR UPDATE SKIP LOCKED` works across independent processes.**

### Failure handling
- Absolute per-job deadline (`PREVIEW_JOB_DEADLINE_MS`, default 10 min) is independent of lease heartbeats — a live-but-stuck worker cannot extend it forever.
- Heartbeat renews lease during MEGA/ffmpeg work; loss of lease aborts the run (`lease_lost`).
- `attempts` (generation budget, max 3) is separate from `claimCount` and `recoveryCount` (max 4). A claim-then-crash does not consume the generation budget.
- Terminal states: `max_attempts`, `worker_recovery_exhausted`, `unsupported_codec` are not auto-retried (`autoRetryBlockedError`).
- SIGTERM/SIGINT abort the active run (SIGTERM → grace → SIGKILL → force-settle timer).

No stale-worker overwrite, no duplicate claiming, no unbounded retries confirmed.

---

## 4. Cache & storage (section 6)

Tests against the **actual** `lib/preview/cache.ts` (isolated temp dir):
- **Active stream never evicted:** `trackPreviewStream` refcount; `evictPreviewCache` skips ids with `activeReaders > 0`. Confirmed: a streamed clip survived eviction while inactive clips were eligible.
- **Orphan clip (no sidecar) reclaimed** as stale.
- **Failed sidecar** not eagerly reclaimed — lingers until grace + LRU (minor storage note, P3).
- **Sidecar writes atomic** (tmp + rename); `readSidecar` validates shape (`isPreviewSidecar`), never throws on corruption.
- `touchPreview` is memory-throttled; `flushPreviewAccessTimes` persists periodically (bounded sidecar writes, no write amplification).
- Orphan work dirs swept at startup (>10 min old).

### Render ephemeral storage (6.1)
- After a restart/redeploy, `data/previews/` is empty but PostgreSQL jobs persist. The meta endpoint detects a completed job with no readable artifact (`artifactValid: false`) and requeues it. `enqueueSyncPreviewJobs` with `verifyArtifacts: true` also requeues completed jobs whose artifact vanished. **Deployment recovery works without a persistent disk.**
- A Render persistent disk is **beneficial but not necessary**: it would avoid redundant regeneration across restarts/instances, but the system correctly regenerates lost artifacts. With multiple Render instances, each instance's ephemeral preview dir is local, so previews are instance-local and may be regenerated redundantly (not corrupted). A persistent disk would improve warm-cache hit rate and reduce MEGA/ffmpeg repeat work, at added cost. Not required for correctness.

---

## 5. Performance (section 7)

Benchmark of the actual `generateHoverForWorker` with a local warm-cache source (no MEGA):
- N=10: 34.8 s total, avg 3480 ms/video, 0 failures, p50 3596 ms, p95 3791 ms, ~8 KB/output, ffmpeg ~2.9–4.4 s/video.
- Concurrency default = 1 (`PREVIEW_MAX_CONCURRENT`), one ffmpeg + one bounded window at a time. Appropriate for a 512 MB-class environment; raising it would multiply memory with no ffmpeg pool isolation.
- Stats endpoint is cached (20 s TTL, single-flight, min-refresh throttle) so the 5 s Settings poll is mostly memory.
- Queue is bounded (maxQueue 8, maxConcurrent 1); no ffmpeg explosion, no DB connection storm from preview work.
- No memory leak indicators: bounded stderr, temp dirs removed in `finally`, streams piped.

**Not tested at 400/1,000 video scale** (validation gap). Recommended safe setting: keep `PREVIEW_MAX_CONCURRENT=1` for ≤512 MB.

---

## 6. Frontend & browser (section 8)

Browser E2E **NOT RUN** — the app is Clerk-gated and no test session token is available; physical touch devices unavailable (permitted to mark NOT TESTED). Verified by code inspection:

**Desktop (VideoCard + preview-manager + PreviewVideo):**
- At-most-one active preview via `acquirePreview`/`releasePreview`. Verified logic.
- Hover → delayed meta poll → loading indicator → local clip; stops on mouseleave. Verified logic + 10 s watchdog prevents infinite spinner.
- Repeated hover reuses page-lifetime meta cache (`cachedCardPreviewMeta`) — zero re-requests.
- Navigation while loading: `runIdRef` invalidates stale chains; `stopPreview()` on unmount/leave. No stale mount.
- Same-tab navigation: `router.push`; no `window.open('_blank')` on cards. Verified.

**Mobile (preview-manager + VideoCard IntersectionObserver):**
- Visibility threshold 0.6, 500 ms dwell, single elected candidate, `MOBILE_VISIBILITY_THRESHOLD`. Only installed on `hover: none` / non-fine-pointer devices, suppressed for `prefers-reduced-motion` and `saveData`. Previews stop when cards leave the viewport area. Not tested on a real device (NOT TESTED).

**Video-title native links (8.3):** `VideoCard` renders titles via Next.js `<Link href="/video/${slug}">` (a semantic `<a>`). Title clicks go through the native `<a>` (Ctrl/Cmd/middle → new tab, right-click → context menu, hover → URL shown); the card wrapper's `router.push` is same-tab and is stopped from firing on the title by `e.stopPropagation()`. Behavior matches the expected table. Thumbnail preview is independent of title links.

---

## 7. Settings → Tools (section 8.4)

The Settings page (`app/account/settings/page.tsx`) exposes three tools:
1. **Repair Thumbnails** → `/account/tools/repair-thumbnails`
2. **Find Duplicates** → `/account/duplicates`
3. **Fix Previews** → `PreviewManagement` (gated server-side by `canManagePreviews`)

Inside Fix Previews, all required elements and backend operations exist and were verified (backend via direct function calls; UI rendering present; browser click-through not run):
- Generate Missing Previews → `POST /api/preview/admin/generate` (idempotent `ensureMissingPreviewJobs`, verifyArtifacts)
- Total / Ready / Missing / Failed / Pending / Queued / Generating counts
- Progress bar + oldest pending age + current job
- Retry failed / Retry unsupported → `POST /api/preview/admin/retry`
- Pause / Resume generation → `PATCH /api/preview/admin/settings` (`previewPaused`)
- Auto-generate during sync toggle (`previewAutoGenerate`)

Not a static render: the admin routes call the real durable job functions. Backend confirmed working; browser interaction NOT TESTED (needs Clerk session).

---

## 8. Security (section 9)

All preview routes authenticate via `getCurrentUser` and authorize via `authorize()`, which loads the video and 404s when `video.megaAccount.userId !== rawUserId` or the MEGA account is `DISCONNECTED`. Every admin route checks `canManagePreviews(user)` and scopes queries by `userId`.

- **Cross-user preview access:** Blocked (owner-scoped, 404 otherwise). Confirmed by code.
- **Path traversal / arbitrary file access:** `videoId` is `Number(videoIdParam)`; non-integer/<=0 → 400. `clipPath`/`sidecarPath` join a numeric id — no traversal possible.
- **Sidecar tampering:** `readSidecar` validates `isPreviewSidecar` (version, ranges, types); untrusted disk bytes never drive decisions.
- **FFmpeg/command injection:** All ffmpeg args come from config constants or computed numeric values; no user input reaches `spawn`.
- **Information leakage:** Errors sanitized (`sanitizeFailureDetail` strips URLs, bounds length); error codes are bounded enum values, never URLs/credentials.
- **Resource exhaustion:** Queue bounded (maxConcurrent 1, maxQueue 8); admin generate is idempotent and single-worker so it cannot launch hundreds of ffmpeg processes.
- **Rate limiting:** **None** on preview/meta endpoints. A user can hammer meta (idempotent, bounded queue prevents ffmpeg exhaustion, but causes DB load). (P2)

No confirmed vulnerability. No cross-user access, no path traversal, no command injection.

---

## 9. Error handling & observability (section 10)

Errors are classified into bounded codes (`source_unavailable`, `unsupported_codec`, `ffmpeg_timeout`, `encode_failed`, `job_timeout`, `lease_lost`, `worker_shutdown`, `max_attempts`, …). `classifyGenerationError` maps ffmpeg/stderr text to codes; `mapOutcomeError` in the worker does the same.

- Retried only when appropriate: `autoRetryBlockedError` blocks `max_attempts`, `worker_recovery_exhausted`, `unsupported_codec` from auto-retry.
- Terminal states reached: attempts exhausted → `failed`; recoveries exhausted → `worker_recovery_exhausted`.
- Frontend distinguishes waiting (`queued`), generating (`generating`), unavailable, unsupported, failed. Polling bounded at 30 s (`waitForCardHoverPreviewDetailed`); `previewFailureCooldownMs` (30 min) prevents tight retry loops. No infinite spinner.
- Logging: structured `[preview]` messages with video id, source kind, bytes, ms. Sidecar `metrics` captures transfer/acquisition/ffmpeg/total ms and scene timestamps.

Recommended monitoring (no paid services): node process metrics (RSS, event-loop lag), PostgreSQL job counts by status, `recoverExpiredPreviewLeases` count, eviction bytes, ffmpeg exit codes, meta endpoint latency. All available from existing logs + `pg_stat_activity`.

---

## 10. Database & migrations (section 11)

- Migrations applied cleanly to a **fresh isolated PostgreSQL database** (4 migration files, in order). Confirmed.
- `PreviewGenerationJob`: unique `idempotencyKey`, status check constraint is a free-text `String` (no DB enum — application-enforced; acceptable), indexes on `[status, nextRetryAt, priority]`, `[videoId, kind]`, `[leaseExpiresAt]`, `[status, completedAt]`. UTC normalized at the SQL boundary (`now() AT TIME ZONE 'UTC'`) to avoid timezone skew. Confirmed in code.
- Repeated syncs / bulk scans cannot create duplicate jobs (idempotency key; `skipDuplicates` on `createMany`; `updateMany` convergence).
- `Video.previewJobs` cascade on delete; `PreviewGenerationJob.videoId` FK with `onDelete: Cascade`.

No production migrations run (per rules).

---

## 11. Findings register

### Confirmed (verified by test/inspection)
None that constitute defects — the race, cache, montage, and migration behaviors all verified correct. The previously-reported "critical encodeMontage truncation bug" was **not reproduced** with correct single-source usage (it was a testing artifact).

### Potential bugs / risks (P2–P3)

| ID | Severity | Finding | File | Confirmed? |
|---|---|---|---|---|
| P-01 | P2 | No rate limiting on preview/meta endpoints; repeated meta calls cause DB load (idempotent + bounded queue prevent ffmpeg exhaustion). | `app/api/preview/[videoId]/meta/route.ts` | Confirmed (code) |
| P-02 | P3 | Failed-preview artifacts are not eagerly reclaimed; they linger in cache until grace + LRU. | `lib/preview/cache.ts` (`evictPreviewCache`) | Confirmed (code/test) |
| P-03 | P3 | Scene inputs use keyframe-aligned input seeking; a scene can include up to one GOP of preceding content. | `lib/preview/ffmpeg.ts` (`encodeMontage`) | Confirmed (code) |
| P-04 | P2 | Render multi-instance + ephemeral per-instance preview storage → redundant regeneration across instances/restarts (not corruption). | `lib/preview/cache.ts` | Confirmed (code) |
| P-05 | P3 | `loadVideo` fetches the row then checks ownership in JS rather than in the SQL `where`. Minor inefficiency, no leak. | `lib/preview/service.ts` (`defaultDeps.loadVideo`) | Confirmed (code) |

### Performance opportunities
| ID | Finding | Recommendation |
|---|---|---|
| O-01 | `PREVIEW_MAX_CONCURRENT=1` serializes all generation; a 400-video backlog takes ~23 min at ~3.5 s/video. | Keep at 1 for ≤512 MB; consider 2 only if memory measured safe. Do not raise blindly. |
| O-02 | Stats endpoint re-stats every artifact on each TTL refresh (O(library) disk). | Already cached 20 s + single-flight; acceptable for dashboard. |
| O-03 | MEGA head/tail bytes are reused between probe and acquisition (`readOrFetchRange`) — good; keep. | — |

### UX improvements
| ID | Finding |
|---|---|
| U-01 | Loading indicator maps pending/queued/generating to truthful labels; terminal states stop the spinner. Already good. |
| U-02 | Mobile visibility/dwell implemented but untested on real devices. |

### Architectural risks
| ID | Risk | Assessment |
|---|---|---|
| R-01 | MEGA integration unverified with real credentials (bytes, rate limits, session expiry). | Can't confirm efficiency/reliability of acquisition without live MEGA. |
| R-02 | Browser E2E not run (Clerk-gated). | Desktop/mobile behavior rests on code inspection. |
| R-03 | Ephemeral Render storage means first view after restart triggers regeneration (bounded, acceptable). | Acceptable; persistent disk optional. |

### Untested areas (explicitly NOT TESTED)
- MEGA end-to-end byte transfer and decryption against live MEGA (no credentials; production not used).
- Browser E2E / Playwright (no Clerk test session; app is auth-gated).
- Mobile on a physical touch device (rule permits NOT TESTED).
- 400/1,000 video production-scale benchmark (only 10-video encode benchmark run).
- Render multi-instance concurrent deployment (reasoned from code, not run).

---

## 12. Scoring (0–10)

| Area | Score | Basis |
|---|---|---|
| Preview correctness | 8 | Montage empirically verified: 6 s, 5 scenes, h264, 360p, silent, faststart, correct scene order. Keyframe-aligned seeking is a minor quality caveat. |
| Generation quality | 7 | Reasonable scene distribution, brightness/duplicate gating, short/long/unknown-duration handling. Not tested on real dark/repetitive content. |
| Queue reliability | 9 | Races, multi-process skip-locking, lease recovery, stale-worker fencing, idempotent enqueue, terminal states all empirically verified. |
| MEGA integration | 5 | Code paths bounded and reasoned sound, but **not tested with live MEGA** (no credentials). Cannot confirm bytes/decryption end-to-end. |
| Cache/storage reliability | 8 | Active-stream protection, orphan reclaim, atomic sidecars, deployment recovery all verified. Render ephemeral caveat. |
| Performance | 7 | ~3.5 s/video, concurrency 1 appropriate for 512 MB, bounded queue. Not bench-marked at 400–1,000 scale. |
| Desktop UX | 7 | Sound single-preview/loading/navigation logic; not browser-run. |
| Mobile UX | 5 | Implemented (dwell, threshold, single candidate) but **not tested on a real device**. |
| Security | 8 | Owner-scoped auth, no traversal, no command injection, sanitized errors. No rate limiting (P2). |
| Maintainability | 8 | Typed, config-driven, well-separated modules, comprehensive tests (710 unit + integration + tsc + build all pass). |
| Production readiness | 7 | Core solid and reliable; held back by untested MEGA, browser, mobile, and large-scale validation. |

---

## 13. Final summary (required questions)

1. **Is the preview system correctly implemented?** — Yes, where verifiable: montage, queue, cache, and migrations are correct and race-safe.
2. **Does the multi-scene montage actually work?** — Yes. Empirically verified: 6 s, 5 scenes (red→green→blue→yellow→purple in order), h264, 640×360, silent, faststart, ~8 KB.
3. **Is scene selection good enough?** — Yes for previews: 10%–90% distribution, brightness/duplicate gating, short/long/unknown-duration handling. Keyframe-aligned seeking is a minor quality caveat, not a defect.
4. **Is MEGA acquisition efficient and reliable?** — Code is bounded and reasoned sound (range merging, budget, alignment, CTR-offset decryption), but **not tested with live MEGA** (no credentials). Cannot confirm efficiency/reliability empirically.
5. **Can the queue safely process hundreds/thousands of videos?** — Yes, the queue mechanisms are sound (idempotent, `SKIP LOCKED`, bounded concurrency 1). Throughput at scale not bench-marked (gap).
6. **Can multiple worker processes operate safely?** — Yes. Verified two separate Node processes: only one claims a job (`SKIP LOCKED`).
7. **Can worker crashes corrupt previews?** — No. Publication is fenced by `claimCount`+`workerId`+lease; atomic rename; a stale worker cannot overwrite.
8. **Can expired jobs become stuck permanently?** — No. Lease expiry → recovery with bounded backoff → terminal `worker_recovery_exhausted` after max recoveries; admin retry available.
9. **Can cache eviction break active playback?** — No. Refcounted active streams are skipped by eviction; verified empirically.
10. **What happens after a Render restart/deployment?** — Artifacts are lost (ephemeral disk) but PostgreSQL jobs persist; missing artifacts are detected and requeued. Correct without a persistent disk.
11. **Memory leaks / excessive CPU?** — No indicators: bounded streams/stderr, temp dirs cleaned in `finally`, concurrency 1.
12. **Does mobile preview behavior work properly?** — Implemented correctly by inspection; **not tested on a real device** (NOT TESTED).
13. **Does Settings → Tools → Fix Previews work end to end?** — UI present; backend (generate/retry/pause/resume/stats) verified via direct calls. Browser click-through not run (NOT TESTED).
14. **Do native video-title links behave correctly?** — Yes: semantic `<a>` via Next.js `Link`; title clicks native (Ctrl/Cmd/middle → new tab), card click same-tab; no popups.
15. **Any security vulnerabilities?** — None confirmed. No rate limiting on preview/meta (P2).
16. **Fix immediately:** Nothing is a confirmed P0/P1 defect. Address P-01 (rate limiting) if preview endpoints are exposed to unauthenticated or high-frequency traffic.
17. **Improve later:** content-hash invalidation, adaptive concurrency, Render persistent disk (optional), mobile E2E, MEGA live testing, 400+ video benchmark.
18. **Unnecessary / do not build:** Redis, a new database, paid storage, AI scene analysis, or a separate microservice — none are justified; the existing PostgreSQL + local disk architecture meets requirements.

---

## Appendix: verification commands & results

Run from `~/Projects/Project_Mega`:
- `npm run test:unit` → **710 pass, 0 fail**
- `npm run test:integration` → **17 pass, 0 fail, 5 skipped**
- `npx tsc --noEmit` → **exit 0**
- `npm run build` (`next build`) → **exit 0**
- Queue race tests (`.kilo-audit/scripts/test-queue-races.mjs`) → all pass (idempotent enqueue, exclusive claim, lease recovery, stale-worker fence, bulk idempotency, retry)
- Multi-process skip-lock test → Worker B correctly `null` while Worker A holds lock
- Cache tests (`.kilo-audit/scripts/test-cache.ts`) → active stream not evicted, orphan clip reclaimed, sidecar atomic
- Encode benchmark (`.kilo-audit/scripts/bench-generate.ts`) → N=10: avg 3480 ms/video, 0 failures, ~8 KB output
- Migrations applied to fresh isolated DB → clean

Temporary audit artifacts (fixtures, scripts, isolated DB `audit_queue_test`) live under `.kilo-audit/` and the local PostgreSQL server; they are not part of the application and should be removed before any commit.
