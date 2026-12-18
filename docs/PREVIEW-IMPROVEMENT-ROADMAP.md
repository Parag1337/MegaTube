# MegaTube — Preview Improvement Roadmap

**Source audit:** `docs/INDEPENDENT-PREVIEW-AUDIT.md`
**Verdict:** Conditionally Ready
**Date:** 2026-11-12

This roadmap prioritizes recommendations from the independent preview audit. Every item lists the problem it solves, expected benefit, implementation complexity, potential downside, and suggested timing. No Redis, new database, paid storage, AI infrastructure, or separate microservice is recommended — none are justified by the findings.

---

## Prioritization key

- **Now:** Do before declaring production ready. Low risk, addresses a validation gap or a real (P2/P3) defect.
- **Next:** Do in the next release cycle. Meaningful benefit, moderate complexity.
- **Later:** Optional; only if operational data shows a need.

---

## Now

### N-1. Validate MEGA acquisition end-to-end (validation gap)
**Problem:** The audit could not test MEGA range requests, AES-CTR decryption, or byte transfer against live MEGA (no credentials available; production credentials were not used). The acquisition code is bounded and reasoned sound, but efficiency and reliability are unconfirmed.
**Benefit:** Confirms the system downloads only what it needs and that decryption boundaries are correct; surfaces any real-world MEGA rate-limit/session behavior.
**Complexity:** Medium. Requires a MEGA test account (not production) and a fixture video; measure `transferBytes` from job `metrics` for a small set of sources.
**Downside:** None beyond test-account setup.
**Timing:** Now — unblock the "MEGA integration" confidence gap before production reliance.

### N-2. Add rate limiting to preview/meta endpoints (P-01, P2)
**Problem:** No rate limiting on `GET /api/preview/:id/meta` (and related routes). A user can hammer meta to enqueue jobs repeatedly. The bounded queue + idempotency prevent ffmpeg exhaustion, but repeated calls add DB load and could trigger many idle jobs.
**Benefit:** Protects the database and queue from abusive polling; cheap to add.
**Complexity:** Low. Add an in-memory or per-user request counter keyed by userId + videoId with a short window; return 429 beyond it.
**Downside:** Slightly more surface to tune; must not block legitimate hover polling.
**Timing:** Now — low effort, real protection.

### N-3. Run a production-scale benchmark (validation gap)
**Problem:** Only a 10-video encode benchmark was run (~3.5 s/video, concurrency 1). 400/1,000-video backlog behavior, queue wait time, and DB query load under bulk generation are unmeasured.
**Benefit:** Validates the "can process hundreds/thousands" question and confirms `PREVIEW_MAX_CONCURRENT=1` is right for a 512 MB environment.
**Complexity:** Medium. Seed an isolated DB with N videos having local warm-cache sources; run the durable worker; record total/avg/P50/P95/P99, CPU, memory, disk, failed jobs, retry count, stats-endpoint latency.
**Downside:** Takes time to run; uses disk for fixtures.
**Timing:** Now — gives an evidence-based concurrency recommendation.

### N-4. Reclaim failed-preview artifacts eagerly (P-02, P3)
**Problem:** Failed sidecar/clips are not evicted until grace + LRU; many failed previews can bloat the cache.
**Benefit:** Reclaims space from known-bad artifacts immediately instead of waiting.
**Complexity:** Low. In `evictPreviewCache`, treat `sidecar.status === 'failed'` as stale-eligible (or add a separate sweep).
**Downside:** Failed artifacts disappear slightly faster; harmless (they're not servable anyway).
**Timing:** Now — small, safe storage win.

### N-5. Fix scene input seeking accuracy (P-03, P3)
**Problem:** `encodeMontage` uses ffmpeg input seeking (`-ss` before `-i`), which is keyframe-aligned. A scene target can start at the previous keyframe, pulling up to one GOP of preceding content into a short scene.
**Benefit:** More representative scene boundaries (a scene actually starts near its requested time).
**Complexity:** Medium. Switch to output seeking (`-ss` after `-i`) or add a `trim=duration=` filter per input; measure CPU cost — output seeking decodes more.
**Downside:** Higher CPU per encode (decode-then-drop). For 1.2 s scenes this is small, but measure before changing.
**Timing:** Now-or-Next — quality improvement, but the current output is already acceptable for previews.

---

## Next

### X-1. Content-hash / source-version invalidation
**Problem:** Invalidation is keyed on `megaNodeId + fileSize`. A video whose bytes changed but kept the same size (rare on MEGA) would not invalidate. More importantly there's no content hash to detect subtle changes.
**Benefit:** Stronger guarantee that a stale preview is never served after a source change.
**Complexity:** Medium. Would require hashing source bytes (expensive) or trusting MEGA's `megaModifiedAt`/ETAG. Weigh cost vs. benefit; fileSize already changes on almost any real edit.
**Downside:** Hashing adds MEGA bytes/CPU.
**Timing:** Next — low urgency given fileSize invalidation already works.

### X-2. Adaptive FFmpeg concurrency
**Problem:** `PREVIEW_MAX_CONCURRENT=1` is fixed. On a larger instance it under-utilizes CPU; on a memory-constrained one it could still over-subscribe if ffmpeg footprints vary.
**Benefit:** Better throughput when memory allows, self-protecting when it doesn't.
**Complexity:** Medium. Derive concurrency from `os.totalmem()` and per-ffmpeg RSS observations; cap at a safe max.
**Downside:** More knobs; risk of memory pressure if miscalibrated.
**Timing:** Next — only after the production-scale benchmark (N-3) shows headroom.

### X-3. Render persistent disk (optional operational decision)
**Problem:** After each Render restart/redeploy, `data/previews/` is empty and every preview regenerates on first view (bounded, correct, but wastes MEGA/ffmpeg).
**Benefit:** Persistent previews avoid redundant regeneration across restarts and improve warm-cache hit rate.
**Complexity:** Low (infrastructure, not code). Mount a Render persistent disk at `data/previews/` and set `PREVIEW_CACHE_DIR` to it.
**Downside:** Adds a paid infrastructure component; contradicts "no paid storage unless necessary." The audit concludes it's **beneficial but not necessary** — the system regenerates correctly without it.
**Timing:** Next — only if regeneration cost becomes an operational pain point. Do not make it a blocking requirement.

### X-4. Browser E2E + mobile device testing (validation gap)
**Problem:** Playwright E2E could not run (Clerk-gated, no test session token); mobile not tested on a real device.
**Benefit:** Confirms desktop hover and mobile visibility/dwell behavior in a real browser.
**Complexity:** Medium. Requires a Clerk test session / middleware bypass for E2E and access to physical or emulated mobile devices.
**Downside:** Test-infrastructure setup.
**Timing:** Next — once a test Clerk session is available.

---

## Later

### L-1. Separate bulk-generation and interactive-hover priorities
**Problem:** Hover jobs (priority 100) and sync backlog (priority 10) share one queue; starvation threshold handles ordering but there's no hard separation.
**Benefit:** Interactive previews always win; bulk work fills idle slots.
**Complexity:** Medium. Two queues or priority classes; added complexity.
**Downside:** Risk of backlog starvation if hover traffic is continuous (mitigated by existing starvation threshold).
**Timing:** Later — only if UI latency for hover previews degrades under bulk load (not observed).

### L-2. Preview generation progress estimates
**Problem:** The UI shows "preparing/waiting/loading" but no % or ETA.
**Benefit:** Better user perception during long generation.
**Complexity:** Medium. Would need per-stage progress from ffmpeg + acquisition.
**Downside:** Added complexity for marginal UX gain on a ~3.5 s encode.
**Timing:** Later — low priority given short encode times.

### L-3. Better prioritization for recently viewed videos
**Problem:** All videos are treated equally by the queue.
**Benefit:** Previews for videos a user is actively browsing appear faster.
**Complexity:** Medium. Track view recency and boost priority on hover.
**Downside:** Adds state; modest benefit.
**Timing:** Later — optional UX polish.

### L-4. Explicit invalidation of stale worker completing after new claim
**Problem:** If a video's source changes (new fingerprint/job), an old job's worker could still complete and mark its (different-fingerprint) job completed; the new job's `generateHoverForWorker` removes stale assets on start, so no corruption, but there's a brief window where an old job reads "completed" while its artifact is about to be replaced.
**Benefit:** Cleaner state transitions across source changes.
**Complexity:** Medium. Fence across jobs for the same video (e.g., a video-level generation token).
**Downside:** Complexity for a non-corrupting edge case.
**Timing:** Later — not a correctness problem today.

---

## Items explicitly NOT recommended (and why)

| Idea | Reason not to build |
|---|---|
| Redis / separate queue store | PostgreSQL `FOR UPDATE SKIP LOCKED` already provides safe multi-process queuing; adding Redis adds operational complexity and a failure domain for no gain. |
| New database | PostgreSQL is the queue and artifact store; sufficient. |
| Paid / external storage | Previews are small derived assets (~8 KB) on ephemeral disk; the system regenerates them correctly. A Render persistent disk is optional (X-3), not required. |
| AI-based scene analysis | The FFmpeg brightness/duplicate gating and distributed sampling are adequate for previews; AI adds cost, latency, and complexity with no measurable quality gap. |
| Separate preview microservice | The in-process worker + PostgreSQL queue is simple and operates safely; a microservice would add deployment/observability complexity for no demonstrated need. |

---

## Suggested rollout order

1. N-4 (failed-artifact reclaim) — trivial, immediate storage win
2. N-2 (rate limiting) — protects DB/queue
3. N-1 (MEGA live validation) — unblocks MEGA confidence
4. N-3 (scale benchmark) — evidence-based concurrency setting
5. N-5 (seeking accuracy) — optional quality polish
6. X-1 … X-4 — as time/need allow
7. L-1 … L-4 — only if telemetry shows a specific gap

Re-evaluate the "Conditionally Ready" verdict after N-1, N-2, and N-3 are complete; if all pass, the system can be promoted to "Production Ready."
