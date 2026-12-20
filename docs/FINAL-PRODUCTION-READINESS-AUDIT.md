# MegaTube — Final Production-Readiness Audit

> **Post-audit update (2026-11-13):** The cold `source-not-local` timeline
> limitation (R7) is resolved, Delete All is now cursor-batched, private pages
> return a real 404, and terminal retry errors are preserved by regression
> test. Deployment is still blocked by unverified Render credential rotation,
> the unapplied Phase 5.1 remediation migration, production dependency
> advisories, and the remaining limitations. See
> [`FINAL-STABILIZATION-REPORT.md`](FINAL-STABILIZATION-REPORT.md) for the
> current evidence and verdict.

**Date:** 2026-11-13  
**Repository:** `/home/parag/Projects/Project_Mega`  
**Branch / HEAD:** `main` @ `e65f36d`  
**Audit type:** Independent, read/write local verification of previews, queue, stats, security, and deployment readiness  
**Production changes:** None. No commits, pushes, deploys, or production data access.

---

## A. Executive Summary and Verdict

### Verdict: **NOT PRODUCTION READY**

The preview subsystem itself is functionally sound in local end-to-end testing. Real MP4 and MPEG-TS sources generate playable H.264 previews, the durable queue survives restarts and recovers stale jobs, Delete All is correctly scoped and transactional on an isolated test database, and authenticated browser flows work on desktop and a 390×844 viewport.

Deployment is nevertheless blocked by operational and security gaps that this audit could not close without production access:

1. **The previously exposed Render PostgreSQL credentials have not been verified as rotated.** They must be treated as compromised. This alone blocks deployment.
2. **No deployment configuration exists in the repository** (no `render.yaml`), and the production migration/start procedure is manual and unverified.
3. **The required production migration has not been applied** (`20261112100000_phase51_remediation_job_accounting`). It is applied and verified only on the local database.
4. **Delete All is synchronous** and can exceed request/proxy timeouts on a large library.
5. **Delete All stream protection is process-local.** A separate worker process or a second app instance is not covered by `activeReaders` / `activeWorkDirs`.
6. **Rate limiting is in-memory and per process**, so it is not a multi-instance control.

### Gate summary

| Gate | Result | Status |
|---|---|---|
| Real MP4 preview generation | 6.04 s, 360×480 H.264, 145 frames, playable | **PASS** |
| Real MPEG-TS preview generation | 6.041667 s, 640×360 H.264, 145 frames, faststart | **PASS** |
| TS scene chronological order | Ascending after fix; wrong before fix | **PASS (fixed)** |
| Durable queue claim / retry / recovery | Stale jobs recovered and completed after restart | **PASS** |
| Delete All correctness | Isolation, live-work skip, idempotence on isolated DB | **PASS** |
| Auth and per-user API scoping | 401 unauthenticated; owner-scoped queries | **PASS** |
| Unit + integration suites | 759 unit pass; 23 integration pass, 5 skip | **PASS** |
| TypeScript / ESLint | tsc clean; 0 lint errors, 123 warnings | **PASS** |
| Production build / start | Build success; local production server smoke test | **PASS** |
| Desktop + mobile-viewport browser E2E | No console/page/network errors | **PASS** |
| Credential rotation | Cannot verify without production access | **BLOCKED** |
| Production migration | Not run against production | **BLOCKED** |
| Deployment automation / rollback | No repo config; manual procedure unverified | **BLOCKED** |
| Multi-instance / cross-process safety | Known process-local limitation | **NOT VERIFIED** |
| Native touch, cross-browser, accessibility, load/soak | Not run | **NOT RUN** |

**Bottom line:** do not deploy this working tree until the three deployment blockers in section I are cleared. The code and local evidence support a release candidate, not a production release.

---

## B. Scope, Environment, and Method

### Scope

- Preview generation for MEGA MP4 and MPEG-TS sources.
- Scene selection and montage ordering.
- Durable PostgreSQL queue: claim, attempts, recovery, retry classification, worker lifecycle.
- Preview cache artifacts, sidecars, statistics, Delete All.
- Authentication/authorization and per-user scoping of preview APIs.
- Desktop and mobile-viewport browser behavior.
- Build, typecheck, lint, production start, and deployment readiness.

### Environment

| Item | Value |
|---|---|
| Local database | PostgreSQL 14+ in Podman container `megatube-pg51`, port `5433`, database `megatube` |
| Local `DATABASE_URL` | `postgresql://***@localhost:5433/megatube?schema=public` (local-only credentials, git-ignored) |
| Local preview cache | `/tmp/opencode/megatube-previews`; isolated TS evidence in `/tmp/opencode/audit/previews-ts-after` |
| Production access | **None** |
| `.env.render` | **Absent** (not created) |
| Worker concurrency | **1** |
| New infrastructure/dependencies | **None added by this audit** |

The pre-existing dev server was stopped because `.env.local` pointed at the Render production database. Both `.env` and `.env.local` were rewritten to the local database before any application testing. `RENDER_DATABASE_URL` was removed from the local environment. No production credentials were reproduced in this report or in any test artifact.

### Method

- Ran the existing Node test suites against the local PostgreSQL database.
- Added focused regression tests for each confirmed defect.
- Generated previews from two real MEGA sources (MP4 and TS) and inspected them with `ffprobe` and direct HTTP requests.
- Restarted the dev server to force stale-job recovery.
- Exercised Delete All only against isolated integration-test fixtures, never against the real local library.
- Signed in through a Clerk development sign-in ticket for browser E2E.
- Built and started the production server on port 3001 and probed unauthenticated endpoints.
- Checked mobile layout at 390×844 with Playwright.

### Honesty notes

- “PASS” means the behavior was reproduced locally with evidence. It is not a guarantee about Render, multi-instance behavior, or production data volumes.
- The 5 skipped integration tests require `MEGA_TEST_EMAIL` / `MEGA_TEST_PASSWORD`; they were skipped, not passed. Real MEGA behavior was instead validated manually with the linked local test account.
- No production credential rotation, production migration, Render deploy, rollback, or load test was performed.

---

## C. Confirmed Bugs, Root Causes, Fixes, and Regression Tests

| ID | Severity | Observed behavior | Root cause | Fix | Verification |
|---|---|---|---|---|---|
| C1 | High | MPEG-TS montage scenes played out of chronological order (e.g. 71.7 s → 358.5 s → 645.3 s → 215.1 s → 501.9 s). | Scenes were sorted by `input.seekSec`, which is **window-relative** for TS sources and therefore usually `0`; acquisition order leaked into playback order. | Added `compareScenesByStart()` and sorted selected scenes by absolute `scene.startSec`. | New unit test `tests/unit/preview-segment.test.ts`; real TS regeneration produced ascending order. |
| C2 | High | An expired/revoked/undecryptable MEGA session was retried like a transient failure, burning the full attempt budget across a backlog. | Session expiry was classified as a generic retryable error; the worker did not update account state or evict the dead session. | Classified `session expired`, `session could not be decrypted`, and `reconnect required` as non-retryable `source_unavailable`; worker evicts the session and marks the account `REAUTH_REQUIRED`; claim query skips `DISCONNECTED` / `REAUTH_REQUIRED` accounts. | `tests/unit/preview-session-expiry.test.ts`, `tests/integration/preview-reauth-claim.test.ts`. |
| C3 | Medium | Source-acquisition/network timeouts were reported as `ffmpeg_timeout`, misdirecting diagnosis. | The generic timeout branch matched before acquisition-specific text. | Map `preview source fetch timed out` / `mega api request timed out` to `download_timeout`; reserve `ffmpeg_timeout` for probe/encode deadlines. | Same unit classification tests. |
| C4 | High | Delete All could race a generating job, delete unknown/unrelated files, report optimistic counts, and leave the queue inconsistent. | No transaction or row lock; artifact removal did not report what actually existed; no live-reader check. | Serialized job rows with `FOR UPDATE`; skip videos with `generating` jobs or active local readers; delete only known artifacts (sidecar, clip, sprite); return actual `filesDeleted`, `bytesFreed`, `jobsDeleted`, `skippedActiveVideos`; invalidate stats cache. | `tests/integration/preview-delete-all.test.ts` (isolation, live work, idempotence). |
| C5 | High | Delete All confirmation checkbox immediately started deletion; the dialog jumped to a progress state; duplicate failure blocks were rendered. | The checkbox handler was wired to the delete action instead of local confirmation state; failure list was duplicated. | Separated `deleteStarted` from `deleteConfirm`; checkbox only enables the button; removed duplicate failure block; dialog reports skipped active videos and accurate counts. | Browser E2E: checkbox gating, cancel, no unintended deletion; no duplicate failure block. |
| C6 | Low | ESLint failed on `ThemeProvider` (`setState` synchronously in an effect). | Hydration state update ran in the effect body. | Deferred the update through `setTimeout`, with cleanup. | Final ESLint: 0 errors. |

### Additional hardening present in the working tree and verified

- Unsupported/undecodable source codecs fail fast as `unsupported_codec` instead of consuming attempts and MEGA traffic.
- Truncated ciphertext fetches are classified as `download_failed`.
- Failed/unpublished artifact cleanup is bounded, grace-based, and preserves active work dirs and streamed clips.
- Queue claim/lease/recovery accounting remains separate from generation attempts.

These changes were exercised by the unit/integration suites and the real-media runs.

---

## D. Test Results

### Final totals

| Gate | Command | Result | Status |
|---|---|---|---|
| Unit tests | `npm run test:unit` | **759 pass, 0 fail, 0 skip** | **PASS** |
| Integration tests | `npm run test:integration` | **23 pass, 5 skip, 0 fail** | **PASS** |
| TypeScript | `npx tsc --noEmit` | Clean | **PASS** |
| ESLint | `npm run lint` | **0 errors, 123 warnings** | **PASS (warnings)** |
| Production build | `npm run build` | Compiled in 11.7 s; TypeScript 3.5 s; 18/18 static pages | **PASS (27 warnings)** |
| Production start smoke | `PORT=3001 npm start` | `/` 200, `/sign-in` 200, `/api/preview/admin/stats` 401; worker started | **PASS** |

**Combined executable tests:** 782 passed, 5 skipped, 0 failed.

### Baseline versus final

| Gate | Before audit | After audit |
|---|---|---|
| Unit tests | 753 pass | **759 pass** (+6) |
| Integration tests | 17 pass, 5 skip | **23 pass, 5 skip** (+6) |
| ESLint | 1 error, 123 warnings | **0 errors, 123 warnings** |
| TypeScript | Clean | Clean |

### Skipped tests

The 5 skips are the real-MEGA tests in `tests/integration/mega-linking.test.ts` (4) and `tests/integration/mega-sync.test.ts` (1), skipped because `MEGA_TEST_EMAIL` / `MEGA_TEST_PASSWORD` were not set. They are **not** counted as passes. The linked local test account was used for manual real-media validation instead.

### Build warnings

`next build` emitted 27 Turbopack warnings about dynamic filesystem access tracing roughly 14,494 project files. The build succeeds, but this is a deployment-size/cold-start risk on Render and should be reviewed before release.

### Not run

- Production deploy, production migration, rollback.
- Multi-instance / multi-worker concurrency test.
- Load, soak, and large-library Delete All timing.
- Native mobile touch testing.
- Firefox/Safari and screen-reader/axe accessibility testing.
- Production credential rotation verification.

---

## E. Real Media and Preview Verification

### MP4 source

| Property | Value |
|---|---|
| Video | 61 |
| Output duration | 6.04 s |
| Resolution | 360×480 |
| Codec | H.264 |
| Frames | 145 |
| Output size | 341,200 bytes |
| Source size | ~4.5 MB MEGA |
| Result | Playable; hover preview played in the browser |

### MPEG-TS source

| Property | Value |
|---|---|
| Video | 5 |
| Source duration | 717 s |
| Source size | 13.4 MB MEGA |
| Pre-fix scene order | 71.7, 358.5, 645.3, 215.1, 501.9 s — **wrong** |
| Post-fix scene order | 71.7, 215.1, 358.5, 501.9, 645.3 s — **ascending** |
| Output duration | 6.041667 s |
| Resolution | 640×360 |
| Codec | H.264 |
| Frames | 145 |
| Output size | 342,547 bytes |
| `faststart` | `true` |
| Sidecar metrics | acquisition 242,387 ms; ffmpeg 3,117 ms; total 245,507 ms |

The TS acquisition took roughly four minutes for 13.4 MB. It completed inside the job deadline, but it is close enough to the deadline that slower production networking should be monitored.

### HTTP artifact checks

| Check | Result |
|---|---|
| Preview clip with `Range: bytes=0-1023` | **206**, `content-range: bytes 0-1023/341790`, `content-type: video/mp4`, `ftyp` present |
| Preview metadata | 200, scenes in ascending order |
| Timeline / VTT for the local-source case | **404** with `timeline.status=unavailable`, reason `source-not-local` |
| Video page player | Present and functional |
| Hover preview | `paused:false`, `readyState:4`, duration 6.041667 |

The timeline 404 is an expected limitation for previews whose source bytes are not locally retained; it is documented in section I rather than treated as a generation failure.

---

## F. Queue, Worker, Recovery, and Delete-All Verification

### Queue lifecycle

- Worker concurrency remained **1** throughout.
- After a dev-server restart, **3 stale jobs were recovered and completed** (videos 219, 217, 218), confirming lease recovery and durable completion.
- Local database after testing: **219 videos**, **3 completed jobs**, **216 legacy failed jobs**.
- The 216 legacy failures all carry `errorCode=max_attempts` and `lastError=Preview generation exhausted its attempt budget.` They predate the fixes. The original cause is not recoverable from these rows, so the UI cannot show it; retrying them after the fixes is the practical next step. The current `failPreviewJob` path preserves the specific code/message, but there is no regression test pinning that contract.

### Delete All

Verified only against isolated integration-test fixtures:

- Deletes only the authenticated user's videos.
- Skips videos with `generating` jobs.
- Skips videos with active local readers.
- Deletes only known preview artifacts, not arbitrary files.
- Reports actual file/byte/job counts.
- Is idempotent; a second run does not fabricate deletions.
- Releases skipped videos once they become idle.

### UI statistics and dialog

- Browser check showed **36 of 219 previews ready** at the time of the check.
- Exactly **one** failure block was rendered.
- The Delete dialog checkbox enables the destructive button; it does not start deletion by itself.
- Cancel closed the dialog without deleting anything.
- The dialog fit the mobile viewport and reported the active-video skip behavior.

---

## G. Security, Authentication, and API Verification

| Check | Result |
|---|---|
| Unauthenticated `GET /api/preview/admin/stats` | **401** |
| Unauthenticated `POST /api/preview/admin/delete-all` | **401** |
| Unauthenticated preview metadata | **401** |
| Signed-in preview page | Loaded through a Clerk development sign-in ticket |
| Delete All scope | `getCurrentUser()` + `canManagePreviews()` + `video.megaAccount.userId` scoping |
| Preview APIs | Per-user ownership checks on metadata/clip/timeline routes |
| Cache headers | `no-store` on stats and Delete All responses |
| Browser console/page/network errors | None observed during desktop or mobile-viewport runs |

### Credential status — deployment blocker

The Render PostgreSQL credentials previously exposed outside their intended secret store must be considered compromised. This audit did **not** connect to production, did not read Render environment variables, and therefore **cannot confirm rotation**. No credential values are reproduced here.

Until the owner confirms that:

1. the Render PostgreSQL password/role credentials were rotated,
2. the old credentials no longer authenticate,
3. the Render Web Service `DATABASE_URL` was updated, and
4. any other copies of the old credentials were removed,

the deployment must be treated as **blocked**.

### Known security limitations

- Preview rate limiting is an in-memory, per-process limiter. It is not a distributed control and does not protect a multi-instance deployment.
- Delete All's live-stream protection is process-local (see section I).
- No independent CSRF, penetration, or dependency-vulnerability assessment was performed in this audit.

---

## H. Browser E2E and Responsive Verification

### Desktop

- `/account/previews` loaded with the signed-in user.
- Stats rendered: `36 of 219 previews ready`.
- One failures block, no duplication.
- Delete dialog: checkbox gates the button; cancel closes safely; progress state does not appear until the action is confirmed.
- Video page rendered the player.
- Hover preview started playback (`paused:false`, `readyState:4`, duration 6.041667).
- No console errors, page errors, or failed network requests.

### Mobile viewport (390×844)

- `/account/previews` and `/video/[slug]` had no horizontal overflow.
- Delete dialog fit the viewport (`x=16`, `width=358`).
- Player present.
- No console errors.

### Screenshots

- `/tmp/opencode/browser-previews.png`
- `/tmp/opencode/browser-delete-dialog.png`
- `/tmp/opencode/browser-hover-preview.png`
- `/tmp/opencode/browser-mobile-previews.png`
- `/tmp/opencode/browser-mobile-video.png`

### Not covered

Native touch gestures, iOS/Android browsers, Firefox/Safari, screen readers, keyboard-only traversal, reduced motion, and slow-network behavior were not tested.

---

## I. Remaining Issues and Deployment Readiness

### I.1 Deployment blockers (must clear before release)

| # | Issue | Impact | Required action |
|---|---|---|---|
| B1 | **Credential rotation unverified.** Render PostgreSQL credentials were exposed and must be treated as compromised. | Unauthorized database access risk. | Rotate the database credentials, confirm the old ones fail, update Render's `DATABASE_URL`, and confirm no other copies remain. |
| B2 | **Required production migration not applied.** `20261112100000_phase51_remediation_job_accounting` exists and is applied locally only. | New code may read/write columns that production lacks; queue accounting can fail. | Back up production, run `npx prisma migrate deploy`, and verify `prisma migrate status` before starting the new build. |
| B3 | **No deployment configuration or verified rollback.** There is no `render.yaml`; README describes manual Render dashboard configuration and manual migration. | Deployment is undocumented/unrepeatable; rollback untested. | Record the exact Render build/start commands, env vars, migration step, health checks, and rollback procedure; rehearse on staging. |

### I.2 High and medium risks

| # | Issue | Impact | Recommendation |
|---|---|---|---|
| R1 | Delete All is synchronous and unbounded. | Large libraries can exceed request/proxy timeouts and leave the UI waiting. | Move to a background job with progress polling, or batch with a hard time budget. |
| R2 | `activeReaders` / `activeWorkDirs` are process-local. | A second app instance or separate worker could unlink a clip being streamed or a work dir in use. | Run a single app+worker instance, or move live-work coordination to the database/Redis before scaling out. |
| R3 | Rate limiting is in-memory per process. | Multi-instance deployments can exceed intended limits. | Use a shared store or an edge/platform rate limiter if scaling beyond one instance. |
| R4 | 216 legacy failed jobs store only `max_attempts`; the original cause is not recoverable. | Users cannot see why those previews failed. | Retry after the fixes. Current code preserves the specific failure at exhaustion; add a regression test to keep it that way. |
| R5 | Build traces ~14,494 files and emits 27 Turbopack warnings. | Larger deploy artifact, slower cold starts, possible platform size limits. | Review dynamic `fs` usage and Next output tracing; constrain traced paths. |
| R6 | TS acquisition took ~242 s for 13.4 MB. | Close to the job deadline on slower networks. | Monitor production timings; consider a larger acquisition budget or smaller windows. |
| R7 | Timeline/VTT returns 404 `source-not-local` for local-source previews. | Spritesheet/timeline features unavailable in that configuration. | Document the limitation or retain/generate the local source needed for timelines. |
| R8 | No load/soak/multi-instance test. | Unknown behavior at production concurrency and library size. | Run a staged load test with the real worker concurrency of 1. |
| R9 | Existing E2E auth specs are stale (legacy `/register` forms). | Auth regression coverage is weaker than it appears. | Update the specs to the current Clerk flow before relying on them. |
| R10 | Native mobile, cross-browser, and accessibility testing not performed. | Unknown device-specific defects. | Add Playwright device projects and an axe/keyboard pass. |

### I.3 Deployment readiness checklist

| Item | Status |
|---|---|
| Code builds and starts locally | **PASS** |
| Unit/integration/type/lint | **PASS** |
| Real MP4 + TS previews | **PASS** |
| Queue recovery | **PASS** |
| Delete All on isolated data | **PASS** |
| Credentials rotated and verified | **BLOCKED** |
| Production migration applied | **NOT RUN** |
| Render env vars confirmed | **NOT VERIFIED** |
| Deployment/rollback procedure documented | **NOT VERIFIED** |
| Multi-instance safety | **NOT VERIFIED** |

**Deployment decision:** **NO-GO** until B1–B3 are closed. R1–R10 should be tracked but do not individually block a single-instance release if accepted in writing.

---

## J. Git Status, Constraints Honored, and Action Checklist

### Git status

- Branch: `main`
- HEAD: `e65f36d` (`docs: final integration report`)
- Working tree: **27 tracked files modified, 18 untracked entries** (including this report), 0 commits created by this audit.
- No push, no deploy, no production change.
- Pre-existing uncommitted Phase 5.1 work was preserved; nothing was reset, checked out, or stashed.
- `.env` and `.env.local` are git-ignored and now point at the local database.
- `.env.render` is absent.
- The Playwright version bump in `package.json` / `package-lock.json` predates this audit and was left untouched.
- No dependencies or infrastructure were added by this audit.
- **Pre-existing vs. audit changes:** most tracked modifications are pre-existing uncommitted Phase 5.1 work. This audit's source fixes are concentrated in `lib/preview/segment.ts`, `service.ts`, `worker.ts`, `jobs.ts`, `cache.ts`, `components/PreviewManagement.tsx`, `components/ThemeProvider.tsx`, and `tests/unit/preview-segment.test.ts`; it added `tests/unit/preview-session-expiry.test.ts`, `tests/integration/preview-delete-all.test.ts`, `tests/integration/preview-reauth-claim.test.ts`, and this report. The remaining untracked files predate the audit and were preserved.

### Constraints honored

| Constraint | Status |
|---|---|
| Work only in `/home/parag/Projects/Project_Mega` | **Yes** |
| Stay on `main` | **Yes** |
| Preserve uncommitted/untracked work | **Yes** |
| No commits/pushes/deploys | **Yes** |
| No production data access | **Yes** |
| Local DB for dev/testing | **Yes** |
| No `.env.render` | **Yes** |
| No new infrastructure/dependencies | **Yes** |
| Worker concurrency 1 | **Yes** |
| No Delete All against real user data | **Yes** — isolated test fixtures only |
| Never reproduce exposed credentials | **Yes** |

### Action checklist

**Immediate (before any deploy)**

1. Rotate the Render PostgreSQL credentials; verify the old credentials no longer authenticate.
2. Update the Render Web Service `DATABASE_URL` and remove stale copies from local/CI secrets.
3. Confirm `MEGA_SESSION_ENCRYPTION_KEY`, Clerk keys, and all required env vars in Render.
4. Back up production and run `npx prisma migrate deploy`; verify `prisma migrate status`.
5. Record the Render build/start commands, health check, and rollback procedure.

**Release candidate validation**

6. Build from a clean checkout and confirm the 27 Turbopack warnings are acceptable.
7. Deploy to a staging/single-instance environment with worker concurrency 1.
8. Smoke-test `/`, `/sign-in`, unauthenticated 401s, worker startup, and one MP4 + one TS preview.
9. Retry the 216 legacy failed previews in controlled batches; monitor acquisition time and error codes.
10. Run Delete All on isolated staging data and confirm counts, skip behavior, and idempotence.

**Follow-up hardening**

11. Make Delete All asynchronous/batched for large libraries.
12. Replace process-local live-work coordination and rate limiting before scaling beyond one instance.
13. Add a regression test pinning specific failure codes at attempt exhaustion.
14. Resolve or document the `source-not-local` timeline limitation.
15. Reduce Next.js filesystem tracing and build warnings.
16. Update the stale E2E auth specs and add mobile/cross-browser/accessibility coverage.

---

**Final verdict: NOT PRODUCTION READY.** The preview implementation is locally validated, but the deployment is blocked by unverified credential rotation, an unapplied production migration, and the absence of a verified deployment/rollback procedure. Clear section I.1 before releasing.
