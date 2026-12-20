# MegaTube — Final Stabilization Report

**Date:** 2026-11-13  
**Repository:** `/home/parag/Projects/Project_Mega`  
**Branch / HEAD:** `main` @ `e65f36d` with uncommitted stabilization work  
**Environment:** local PostgreSQL (`localhost:5433`), production build on
`localhost:3001`, Chromium/Chrome, mobile Chrome 390×844, Firefox  
**Production changes:** none. No commits, pushes, deploys, production
migrations, credential rotation, or production data access were performed.

---

## A. Executive Summary and Verdict

### Verdict: **STABILIZED LOCALLY — NOT YET PRODUCTION READY**

The preview subsystem now passes all executed local regression suites: cold MP4
and MPEG-TS timelines, hover playback, failed-job recovery, Delete All
isolation, queue lease recovery, cache cleanup, authenticated browser
journeys, and a production build. The two highest-impact correctness defects
found during this pass are fixed and covered by tests:

1. **Cold timeline previews** now generate a usable sprite/VTT from the same
   acquired hover windows when the warm cache is absent. The previous
   `timeline-unavailable` path for uncached MP4/TS sources is gone.
2. **Private and unknown video pages now return a real HTTP 404** instead of a
   streamed HTTP 200 not-found shell. The root app shell no longer forces every
   page through a Suspense boundary.

Deployment remains **NO-GO** for reasons outside the preview code:

- The exposed Render PostgreSQL credentials have **not been verified as
  rotated**.
- The production `20261112100000_phase51_remediation_job_accounting`
  migration has **not been applied/verified**.
- `npm audit --omit=dev` reports **9 production dependency vulnerabilities**
  (1 critical, 7 high, 1 moderate), including a critical `next@16.3.4`
  advisory. The app was not dependency-upgraded during this stabilization.
- Only one Web Service instance is safe: the worker, rate limiter, Delete All
  in-flight guard, and cache locks are process-local.
- WebKit E2E and live MEGA linking E2E remain unexecuted/skipped on this host.

These are honest blockers, not test failures hidden by skips.

---

## B. Scope, Constraints, and Environment

### In scope

- Cold MP4 and MPEG-TS timeline preview generation.
- Recovery of legacy failed preview jobs.
- Delete All correctness and bounded execution.
- Preview queue/worker restart recovery and retry semantics.
- Preview cache cleanup/eviction safety.
- Full local unit/integration/browser regression.
- Production build, production-start smoke, and deployment/security review.

### Constraints preserved

- Work stayed in `/home/parag/Projects/Project_Mega`, on the current branch.
- No new branch, worktree, commit, push, deploy, production migration, or
  credential rotation.
- No `.env.render`; no Redis, R2, microservices, or new infrastructure.
- Worker concurrency remains 1.
- Original MEGA files, other users' previews, unrelated files, active streams,
  and active generation were not deleted.
- Local database only; `.env` and `.env.local` point at `localhost:5433` and
  were restricted to mode `600`.
- All changes remain uncommitted/untracked.

### Local data snapshot

| Item | Count |
|---|---:|
| Videos | 219 (all private) |
| Preview jobs completed | 8 |
| Preview jobs failed (legacy) | 211 |
| Sidecars | 11 |
| Sidecars with hover | 8 |
| Sidecars with timeline | 9 |
| Sidecars with both | 6 |
| Hover clips | 8 |
| Timeline sprites | 9 |

The 211 failed rows are legacy `max_attempts` rows from before specific error
preservation. They were not mass-retried. Five representative rows were
retried under control (§E).

---

## C. Root Causes and Fixes

| Problem | Root cause | Fix | Regression evidence |
|---|---|---|---|
| Cold MP4/TS timeline was unavailable until a dense warm-cache pass | Timeline generation assumed a fully cached source and a single-pass extraction over the whole file | Reuse acquired hover windows for a coarse sprite, carry exact irregular timestamps in `TimelinePreviewInfo.times`, and emit matching VTT cues | `preview-segment.test.ts`, `preview-service.test.ts`, `preview-service-generation.test.ts`; real videos 5/61 and browser timeline test |
| MJPEG sprite encode failed on non-full-range YUV | libx264 rejected the source pixel format | Force `format=yuvj420p` for sprite encoding | Unit + real sprite generation |
| Cold TS windows could fail at EOF | Sampling reached a truncated, undecodable final window | Stop cold sampling at 90% of duration; final VTT cue still spans to true duration | Unit tests + real MPEG-TS video 5 |
| Cold timeline could start with a blank/missing first cell | First sampled window was far into the source | Label the first cell `0` when the first sample is within 15% of duration | Unit VTT/segment tests |
| Hover clips disappeared when a later generation failed | Timeline publication was coupled to hover asset presence | Preserve a valid timeline when hover clips are removed; repair sidecars on timeline request | Service/cache unit tests |
| Cached previews flashed the loading badge | Local preview began before cached state was known | `beginLocalPreview(url, { showLoading })`; cached previews mount without the badge | `preview-loading.spec.mjs` cached-preview test |
| Private/unknown video page returned HTTP 200 not-found HTML | `AppShell` wrapped all children in `Suspense`; `useSearchParams()` required it | Removed root Suspense; a small `useSyncExternalStore` location store patches history for same-path query changes; real `notFound()` status is now preserved | `mega-accounts.spec.mjs` asserts 404; Shuffle E2E covers same-path query navigation; production smoke 404 |
| Delete All held one large transaction/parameter set | One unbounded pass over all videos | Cursor batches (`PREVIEW_DELETE_ALL_BATCH_SIZE`, default 200) with per-batch cleanup and active-work protection | Integration test forces batch size 2; 3/3 pass |
| Exhausted retries replaced the real error with a generic code | Failure path did not preserve the specific code at terminal status | Keep `errorCode`/`lastError` through exhaustion; add test | `preview-jobs.test.ts` attempt-exhaustion test |
| Sign-out could no-op before Clerk hydrated | Gating on hydrated `useClerk().user` | Always call `clerkSignOut` | `auth-navigation.spec.mjs` user-menu sign-out test |

No preview generation-version bump was made. Existing sidecars are repaired on
timeline request instead of regenerating every hover.

### Reconciliation with the prior production-readiness audit

| Prior finding | Status in this pass |
|---|---|
| R7: timeline/VTT returned 404 `source-not-local` for uncached sources | **Resolved.** Cold MP4/TS timelines are generated from acquired windows and verified in the real player. |
| R1: Delete All was synchronous and unbounded | **Partially resolved.** Cursor batches bound transaction/parameter size; the request is still synchronous, so a very large library can still approach proxy timeouts. A background job/progress API remains future work. |
| Specific terminal error preservation had no regression test | **Resolved.** Attempt-exhaustion test asserts `encode_failed` and the detailed message survive. |
| E2E suites assumed legacy local auth/public videos | **Resolved.** Clerk ticket-based authenticated E2E and private ownership isolation are in place. |
| Private/unknown pages returned a streamed 200 not-found shell | **Resolved.** The unsuspended shell now preserves a real 404. |
| WebKit/browser coverage | **Partially resolved.** Chrome full suite, mobile Chrome, and Firefox are covered; WebKit is blocked by host libraries. |
| Live MEGA linking E2E | **Still skipped.** No test MEGA credentials are configured. |

---

## D. Cold Timeline Previews

### Behavior

- A timeline request for a source without a warm dense sprite now:
  1. acquires a bounded set of hover windows,
  2. extracts frames from those windows,
  3. encodes a coarse sprite from the frames,
  4. stores exact timestamps for irregular cells, and
  5. serves a VTT whose cues use those timestamps.
- Cold fallback requests at most
  `min(PREVIEW_COLD_TIMELINE_SCENES, PREVIEW_MONTAGE_MAX_RANGES)` windows.
  The default 8 is capped to 6 by the merged-range budget.
- Sampling ends at 90% of duration to avoid undecodable truncated TS windows.
- Malformed or unsorted `times[]` arrays fall back safely rather than emitting
  invalid VTT.

### Real-source verification

| Source | Container | Duration | Result |
|---|---|---:|---|
| Video 5 (`welcome-home-pegging`) | MPEG-TS (`video/mp2t`) | 717 s | Timeline ready; VTT served; browser hover/seek verified |
| Video 61 (`ol-98cccbd49092c560bd3c820dd4b1b49b`) | MP4 | 30.016 s | Timeline ready; VTT served; browser hover/seek verified |

Browser test `timeline.spec.mjs` verifies the actual player: hover shows the
sprite cell, moving across cues updates the cell, and click seeks playback.
HTTP 200 alone was not treated as proof.

### Real sprite integrity check

For the three retried cold-window jobs that produced timelines, every one of
the 10 sprite cells was decoded and checked for non-blank content (PIL RGB
mean/std). Sprites are 1600×90 with 160×90 cells.

| Video | Sprite bytes | Cells | Cell mean range | Cell std range | Blank cells |
|---|---:|---:|---|---|---:|
| 74 | 38,934 | 10 | 82.8–91.7 | 53.2–54.6 | 0 |
| 82 | 28,260 | 10 | 91.6–119.4 | 40.6–54.2 | 0 |
| 89 | 33,575 | 10 | 123.9–147.0 | 53.8–63.9 | 0 |

During generation, some TS cells logged `libopenh264` decode errors
(`exit 69`, invalid NAL unit size) at exact seek points. The frame-retry
offsets recovered neighboring decodable frames; the final sprites above are
non-blank. These logs are expected resilience evidence for truncated TS
windows, not silent success claims.

---

## E. Failed-Job Recovery

Five legacy failed jobs were retried under control, one at a time through the
durable worker:

| Job | Video | Result | Attempts | Timeline |
|---:|---:|---|---:|---|
| 46 | 46 | completed | 1 | Not generated: `durationSeconds=null` (hover-only TS source) |
| 74 | 74 | completed | 1 | 10 cells, source `windows` |
| 82 | 82 | completed | 1 | 10 cells |
| 89 | 89 | completed | 1 | 10 cells |
| 90 | 90 | completed | 1 | Not generated: `durationSeconds=null` (hover-only TS source) |

All five completed on the first controlled attempt. Three produced real
timeline sprites; two produced hover previews but no timeline because their
container duration is unknown. That is a source limitation, not a queue
failure. The remaining 211 legacy rows still carry generic `max_attempts`
codes and were deliberately not mass-retried, to avoid uncontrolled MEGA
bandwidth and worker load.

Retry semantics now preserve the specific terminal error. The integration test
sets a job to its final attempt, fails it with `encode_failed`, and asserts:

- status is `failed`,
- `errorCode` is still `encode_failed` (not `max_attempts`),
- the detailed message survives,
- `attempts == maxAttempts`,
- automatic retry is not re-enabled.

---

## F. Delete All Correctness

Delete All now processes the caller's videos in bounded cursor batches
(`PREVIEW_DELETE_ALL_BATCH_SIZE`, default 200). Each batch:

- scopes by `getCurrentUser()` and `video.megaAccount.userId`,
- excludes jobs in `generating` and assets with active readers,
- deletes only idle preview assets and job rows,
- runs orphan cleanup per batch,
- reports deleted/skipped/failed counts without deleting MEGA originals.

Integration coverage (`preview-delete-all.test.ts`, 3 tests) forces batch size
2 and verifies:

1. only the caller's idle videos are removed, with accurate counts;
2. a second Delete All is idempotent and still protects live work;
3. a released stream becomes deletable while live generation remains
   protected.

Cross-process protection is still process-local. Single-instance deployment is
required.

---

## G. Queue, Worker, and Cache

### Queue / worker

- Integration tests cover claim fencing, heartbeat loss, expired-lease
  recovery, transient retry backoff, unsupported terminal classification,
  manual retry exactly once, missing-artifact requeue, valid-artifact skip,
  pause semantics, idempotent enqueue, stats caching, and claim-count fencing.
- Attempt exhaustion preservation is now pinned by a new integration test.
- Five real retries completed with no duplicate claims and no stale worker
  publication.
- The production-start worker logged `[preview] durable worker started`.
- Worker concurrency remains 1.

### Cache

Unit coverage includes failed-generation temp cleanup, aborted/deadline
cleanup, stale work-dir reclamation, live-generation protection, mid-stream
protection, valid published asset preservation, hover-failure cleanup that
preserves a timeline, orphan reclamation with grace, idempotent cleanup,
bounded cleanup, error swallowing, store stats, and LRU eviction by byte size
and entry count.

No destructive real-cache eviction test was run against the shared local
preview directory; eviction is covered in isolated temp directories. The real
local sidecars listed in §B were preserved.

---

## H. Test Evidence and Exact Totals

### Automated tests

| Suite | Run | Pass | Fail | Skip | Notes |
|---|---|---:|---:|---:|---|
| Unit | `npm run test:unit` | **765** | **0** | **0** | Final product source rerun; shell UI is covered by E2E |
| Integration | `npm run test:integration` | **24** | **0** | **5** | 29 total; 5 live-MEGA tests skipped without credentials |
| Chrome E2E, production build | full `--project=chrome --workers=1` | **56** | **0** | **1** | 57 total; live MEGA linking is the only skip |
| Mobile Chrome 390×844 | targeted auth/navigation/preview/timeline | **23** | **0** | **4** | 27 total; 4 pointer-hover tests are desktop-only (touch long-press is covered by the Chrome hardening suite) |
| Firefox | targeted auth/preview/timeline | **21** | **0** | **0** | 21 total |
| WebKit | not run | — | — | — | Blocked: host lacks `libicu74` and `libjpeg-turbo8`; not counted as pass |

### Static and build checks

| Check | Result |
|---|---|
| `npx tsc --noEmit` | **Clean**, no errors |
| `npm run lint` | **0 errors**, **119 warnings** |
| `npm run build` | **Success**; final rebuild compiled in **6.8 s**; TypeScript **2.2 s**; 18/18 static pages; **27 Turbopack warnings** |
| Production start | Ready in **104 ms**; worker started; home 200; sign-in 200 |
| Production private video, signed out | **404** |
| Production unknown video | **404** |
| Production unauth admin stats | **401** |
| `npm audit --omit=dev` | **9 vulnerabilities** (1 critical, 7 high, 1 moderate) |

### Reproduction commands

```bash
npm run test:unit
npm run test:integration
npx tsc --noEmit
npm run lint
npm run build

# Production-build browser suite (server already running on :3001)
E2E_BASE_URL=http://localhost:3001 \
  npx playwright test --project=chrome --workers=1
```

Authenticated E2E additionally requires `E2E_CLERK_USER_ID` (and the Clerk
secret in the local env) pointing at a disposable test user. Do not print
tickets or use an owner account as the test fixture.

Build warnings are non-fatal Turbopack warnings; no build errors. The
critical dependency advisory is a deployment blocker, not a test pass.

### Browser-level assertions beyond HTTP status

- Hover preview is `muted`/`autoplay`, exactly one at a time, and destroyed on
  mouseleave.
- Cached previews do not flash the loading badge; cold/ready previews keep it
  until playback; failures/timeouts/leaves remove it.
- Clicking a card navigates the current tab and never opens a popup; listing
  clicks are same-tab; the watch page never uses the hover embed.
- Touch long-press previews and restores on lift; quick tap navigates without a
  preview.
- Real video page playback is exercised, not just preview endpoint responses.
- Timeline hover cell and click-to-seek are exercised in the real player.
- Private page, non-owner media, and non-owner preview APIs are denied.
- A supplemental same-path query navigation check (ordinary search → Shuffle)
  collected **0 console errors and 0 hydration/React warnings**. The assertion
  is also part of the Shuffle E2E regression.

---

## I. Browser and Mobile Regression

- **Chrome (desktop, production build):** full suite **56 passed, 0 failed,
  1 skipped** (57 total; live MEGA linking skipped).
- **Mobile Chrome (390×844, touch):** targeted suite **23 passed, 0 failed,
  4 skipped** (27 total). The four skips are pointer-hover tests that are not
  meaningful on a touch device; touch long-press/quick-tap behavior is covered
  by the mobile-context tests in `hardening.spec.mjs` (part of the full Chrome
  run). Skipped tests are not counted as passes.
- **Firefox:** targeted auth/preview/timeline suite **21 passed, 0 failed,
  0 skipped**.
- **WebKit:** not executed. The host is missing `libicu74` and
  `libjpeg-turbo8`; installing host packages was out of scope. This remains an
  unverified browser surface and is not reported as a pass.
- **Live MEGA linking:** skipped because `MEGA_TEST_EMAIL` /
  `MEGA_TEST_PASSWORD` are absent. Disposable Clerk users and fake MEGA rows
  cover account UI, reconnect, disconnect, privacy, and empty states without
  touching a real MEGA account.
- **Same-path query regression found and fixed during this pass:** the first
  `popstate`-only hook left Shuffle stale when navigating from
  `/search?q=ordinary` to `/search?q=%23random`. The hook now observes
  `pushState`/`replaceState`, and the strengthened E2E assertion passes with
  zero console/hydration errors.

---

## J. Performance and Build Tracing

- Production build compiled in 6.8 s on the final rebuild (the immediately
  preceding build compiled in 1.87 s); TypeScript completed in 2.2 s;
  18/18 static pages generated.
- Production server was ready in 104 ms and started the durable worker.
- No load, soak, or capacity test was run. This report does not claim
  production throughput or latency SLOs.
- Cold timeline generation shares already-acquired hover windows, avoiding a
  second full download for the warm-cache-miss case.
- Cold fallback is capped at 6 merged ranges by default, bounding decode work.
- Sampling stops at 90% to avoid repeated EOF decode failures on truncated
  transport streams.
- Cached preview start avoids an unnecessary loading flash; no extra preview
  request is made for already-ready assets.
- The media/preview cache remains LRU-bounded with live-stream and
  live-generation protection.

---

## K. Deployment Preparation

A concrete, non-secret runbook is checked in at
[`docs/RENDER-DEPLOYMENT-CHECKLIST.md`](RENDER-DEPLOYMENT-CHECKLIST.md). It
covers:

- credential rotation and verification,
- required Render env vars (Clerk, database, encryption key, optional cache
  paths),
- build/start commands,
- migration order and verification,
- health checks and production-build smoke tests,
- persistent-disk vs ephemeral-cache decision,
- rollback that does not reverse additive migrations,
- post-deploy monitoring.

Deployment is intentionally blocked. The current environment has no
`.env.render`, no production credentials, and no production access.

### Migration state

Local PostgreSQL has all four migrations applied:

1. `20260914140755_init_postgres`
2. `20260914150000_postgres_search`
3. `20261111120000_phase51_preview_generation`
4. `20261112100000_phase51_remediation_job_accounting`

The last migration adds `claimCount`, `recoveryCount`, and the partial
recovery index. The production application must not receive this code until
the migration is applied and verified.

---

## L. Security and Privacy Review

### Verified locally

- Private/unknown video pages return **404** with no player, title, thumbnail,
  or media. The previous streamed-200 shell is fixed.
- Signed-out media and preview APIs return **401**.
- Non-owner media and preview APIs return **403/404**; preview existence is not
  leaked.
- Admin preview routes return 401 signed out and enforce owner/operator scope
  when signed in.
- Delete All is scoped to the caller and protects active streams/generation.
- Preview sidecars and queue rows store no MEGA session material, file keys, or
  source URLs.
- `.env`/`.env.local` are git-ignored and now mode `600`; `.env.render` is
  absent; no Render database credentials were found in tracked live files.
- No secrets were added to code, docs, or responses. Clerk sign-in tickets used
  by tests were short-lived and were not written to the repository.

### Unverified / residual

- Render PostgreSQL credential rotation is not verified; the exposed
  credentials must be treated as compromised.
- The local production build and E2E run used a **Clerk development instance**
  (the browser logs "Clerk has been loaded with development keys"). Production
  Clerk keys, allowed origins, and sign-in redirect URLs are unverified. Do not
  deploy with the development instance.
- The critical Next.js advisory and other production dependency advisories are
  not patched in this worktree.
- The local production response does not set HSTS, a Content-Security-Policy,
  `X-Content-Type-Options`, `X-Frame-Options`, or a Referrer-Policy. These must
  be added at the platform/proxy layer or in Next.js config and re-tested.
- Rate limiting and Delete All in-flight protection are process-local, not
  distributed.
- No independent penetration test, CSRF audit, or production secret scan was
  performed.
- WebKit security behavior is unverified.

---

## M. Residual Risks, Blockers, and Recommendation

### Blockers (must close before deployment)

1. Rotate and verify the exposed Render PostgreSQL credentials; update the
   Render service and confirm the old credential fails.
2. Apply and verify `20261112100000_phase51_remediation_job_accounting` on
   production after a backup.
3. Patch production dependencies, especially the critical `next@16.3.4`
   advisory; rebuild and rerun the regression suite.
4. Configure and verify the **production** Clerk instance (keys, allowed
   origins, redirect URLs). The local build used development keys.
5. Deploy exactly one Web Service instance, or replace the process-local
   worker/rate-limit/Delete All guards with distributed equivalents first.
6. Decide and configure persistent storage for `data/` (thumbnails, media
   cache, previews) or explicitly accept regeneration after every restart.

### Known limitations

- 211 legacy failed preview jobs remain; they should be retried in bounded,
  monitored batches, not mass-requeued.
- Two retried TS sources (videos 46/90) have unknown duration and therefore
  hover-only previews. A better duration probe is future work.
- Some truncated TS windows produce recoverable decoder misses; sprites are
  verified non-blank but cell variety may be lower than a dense warm-cache
  sprite.
- WebKit and live MEGA linking are not verified on this host.
- Four pointer-hover tests are intentionally skipped in the mobile target;
  touch long-press/quick-tap behavior is covered by the mobile-context Chrome
  hardening tests, not by synthetic hover.
- No production load/soak test was performed.

### Recommendation

**Keep production blocked.** The preview stabilization work is locally
verified and ready for review, but the credential, migration, dependency, and
single-instance/disk issues are deployment blockers. After those are closed,
run the checklist's smoke set against a staging deployment with disposable
fixtures before promoting to production.

**Final verdict: NO-GO for production; local stabilization accepted.**
