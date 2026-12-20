# MegaTube Download Stabilization, Durable Batches & Undownloaded — Final Report

**Date:** 2026-12-16  
**Status:** implemented, tested, **not committed**  
**Scope:** download crash/resource stabilization, durable Watchlist batch
downloads, persistent Undownloaded failures, Settings UI, regression tests,
and preservation of playback/timeline/montage behavior.

---

## 1. Executive summary

The download path is now split into two layers with one authority each:

- **`lib/download-jobs.ts` is the only concurrency and byte-stream
  authority.** It owns active slots, the bounded wait queue, cancellation,
  progress, retention and scoped deduplication. Transfers remain process-local
  because an HTTP response cannot survive a server restart.
- **Prisma rows are durable accounting only** (`DownloadBatch`,
  `DownloadBatchItem`, `UndownloadedVideo`). They record what the user asked
  for, what the browser has been allocated, what failed, and what must be
  retried. They never pretend that an in-memory transfer survived a restart.

The Watchlist now creates one durable batch for the whole watchlist, allocates
each item through the existing job registry, and dispatches each file through
the existing hidden-iframe attachment path. Batch progress is polled with
**one batch request per ~1.5 s**, not one request per video. A batch only
reaches `completed` / `completed_with_errors` after every item is terminal;
an explicit Cancel is terminal and cannot be overwritten by a late poll.

Failed single and batch downloads now enter a persistent **Undownloaded**
list under Settings, with title/thumbnail/reason/attempt/timestamp/expiry
snapshots. Rows expire after seven days by default and are removed
opportunistically without a background scheduler. Retry, Retry All, and manual
Remove use the same batch/job path and respect the same concurrency cap.

**Final gates**

| Gate | Result |
|---|---|
| `npm run test:unit` | **793 pass, 0 fail, 0 skip** |
| `npm run test:integration` | **30 pass, 5 skipped, 0 fail** |
| `npx tsc --noEmit` | pass |
| `npm run lint -- --quiet` | **0 errors** |
| `npm run build` | pass |
| Focused download suite | **44 pass** |
| Focused batch/Undownloaded suite | **12 pass** |

The five skipped integration tests require real `MEGA_TEST_EMAIL` /
`MEGA_TEST_PASSWORD` access and a live MEGA account.

No commits or pushes were made. Pre-existing unrelated working-tree changes
were preserved.

---

## 2. Confirmed crash / resource defects addressed

These are the concrete failure classes fixed or covered by this phase:

1. **Post-abort stream errors could escape as uncaught errors.**
   A browser disconnect could destroy the consumer while MEGA or the decryptor
   still emitted an error. `nodeToWebSafe` now swallows errors after the
   consumer is gone, the download pipeline tears down every stage explicitly,
   and the cancel hook classifies a consumer abort **before** the pipeline can
   mistake it for an integrity failure.

2. **A download could be mistaken for a complete file after a short read.**
   The download route now checks the exact ciphertext length and the exact
   plaintext byte count; a short/long upstream body fails the job instead of
   producing a short attachment. Full-file streams retain MEGA MAC
   verification. Range responses use exact-byte guards because a partial
   range cannot verify a full-file MAC.

3. **Whole-file buffering was a regression risk.**
   The response is a backpressured web stream over the existing Node stream
   pipeline. A regression test holds the upstream after its first 64-byte
   chunk and proves the client receives plaintext before the upstream
   finishes. No ZIP, no temp full-file copy, and no FFmpeg is used by
   downloads.

4. **The temporary MEGA download-URL cache was unbounded.**
   It is now capped at 256 entries (test hook can lower it), prunes expired
   entries, and shares in-flight URL lookups per node.

5. **A duplicate GET for the same queued job could hang forever.**
   `beginDownloadJob` now rejects a second waiter for a job that is already
   starting, and `drain` rejects any inconsistent leftover waiter instead of
   silently dropping it. Covered by a focused regression test.

6. **Hidden iframes could accumulate.**
   Tracked attachment iframes have a 13-hour safety TTL. The batch runner
   records which job frame it created and releases it on terminal state,
   explicit cancel, or when an interrupted item is requeued. It never touches
   another tab's or an individual download's frame.

7. **Requests could abort in the grant/attach window.**
   The route now checks the request signal again after attaching its listener
   and cancels/settles the job with HTTP 499 rather than leaving a transfer
   running for a browser that is already gone.

8. **There was no durable batch accounting.**
   Previously, a browser refresh or a backend deploy lost all knowledge of
   which videos had been selected, started, completed, or failed. A durable
   batch and one item row per video now survive refresh/restart/deploy and
   are reconciled against the process-local registry.

9. **Duplicate batch creation and start/cancel races.**
   Batch creation is serialized per user with a PostgreSQL transaction
   advisory lock and re-checks the active set inside the lock. Start/cancel
   races are closed by marking cancellation first, re-reading item rows,
   conditionally updating item/batch rows, and re-checking the batch after a
   job is attached. A late poll cannot reopen a cancelled batch.

10. **Undownloaded observations could double-count attempts.**
    Failure recording is keyed by an attempt id (`job:<id>`,
    `preflight:<item>:<attempt>`, or a seeded test id) and uses an atomic
    conditional increment, so the handler and batch reconciliation observing
    the same failed job count it once.

---

## 3. Architecture

### 3.1 Process-local transfer registry — `lib/download-jobs.ts`

States: `queued -> running -> completed | failed | cancelled`; terminal states
are one-way and idempotent.

- Active limit: `MAX_CONCURRENT_DOWNLOADS` (default **2**, clamp 1–8).
- Wait queue: `MAX_QUEUED_DOWNLOADS` (default 32).
- Per-user non-terminal cap: `MAX_CONCURRENT_DOWNLOADS_PER_USER` (default 10).
- Browser start deadline: 120 s; queue wait timeout: 2 h; runtime cap: 12 h;
  terminal retention: 30 min; retained snapshots capped at 200.
- Dedupe is scoped by `(user, video, scope)`:
  - individual/manual downloads use `scope = "single"`;
  - batch items use `scope = "batch:<batchId>"`.
  This prevents a batch from attaching to, or cancelling, an unrelated
  individual transfer.
- Cancel aborts the upstream fetch/decrypt chain, releases the slot, settles
  the job, and rejects a queued waiter exactly once.
- Progress is the server-produced verified byte count, exposed as
  `bytesTotal`, `bytesSent`, and integer percent. No credentials, URLs, or
  controllers appear in snapshots.

### 3.2 Durable batch accounting — `lib/download-batches.ts`

Models:

- `DownloadBatch`: user, source (`watchlist | undownloaded | videos`),
  status, total, timestamps.
- `DownloadBatchItem`: one row per selected video, ordered by `position`,
  with `status`, `jobId`, `attempts`, error, and timestamps.

Behavior:

- Creation resolves the source selection server-side and creates one batch
  plus item rows in a transaction. Same source + exact video set returns the
  active batch (`created: false`), including under concurrent requests.
- Batch statuses: `queued`, `running`, `completed`,
  `completed_with_errors`, `cancelled`. A non-terminal batch never reports
  completed while any item is pending/queued/downloading.
- `syncBatch` reconciles durable items with the in-memory jobs:
  - missing job (restart/retention) -> `failed`, with a restart reason and an
    Undownloaded record; **never `completed`**;
  - completed job -> `completed` (and clears an Undownloaded row);
  - failed job -> `failed` + Undownloaded record;
  - client-cancelled job -> requeued to `pending` up to
    `MAX_CLIENT_RESUME_ATTEMPTS = 3`, so a browser refresh/navigation does not
    permanently lose that video;
  - explicit `Batch cancelled.` cancellation is not requeued.
- Item writes are conditional and chunked (25 at a time). Batch writes are
  conditional on a still-active status. A cancellation or another poll wins
  over stale snapshots.
- Cleanup is opportunistic: terminal batches older than 30 days are deleted;
  abandoned active batches older than 7 days are cancelled. No continuous
  scheduler is used.
- Max batch size is **2,000** videos; explicit selections are normalized and
  checked for user visibility.

### 3.3 Batch client runner — `components/batchDownloadClient.ts`

This is **not a second scheduler**. The server still owns slots and queueing;
the browser only has to initiate attachment responses.

- On start/resume: create/fetch the durable batch, then drive it.
- One batch-status poll per ~1.5 s; no per-item polling.
- Capacity is derived from the server's `limit`/`active` and local in-flight
  items. The server registry remains the hard cap.
- For each pending item: atomic server claim -> existing job -> dispatch hidden
  iframe. One item failure never stops the loop.
- Duplicate starts are prevented by the server claim, the per-item `starting`
  set, and the scoped dedupe. A terminal/running job is not re-dispatched.
- Cancellation aborts the runner, asks the server to cancel only that batch,
  releases the batch's frames, and marks the batch terminal.
- On resume after refresh, active batches are listed server-side and their
  item states (including requeued interrupted items) are reconciled before
  driving continues.

### 3.4 Persistent Undownloaded — `lib/undownloaded.ts`

- One row per `(user, video)`; repeat failures update the same row.
- Stores: user, video, title, thumbnail, reason, attempts, last attempt id,
  first/last failure timestamps, expiry.
- Default retention: **7 days** (`UNDOWNLOADED_RETENTION_DAYS`, 1–365).
- Expired rows are swept opportunistically from list/retry/batch-count paths;
  no timer or worker.
- Success (`recordSuccess` after the verified stream, or batch reconciliation
  of a completed job) deletes the row.
- Manual Remove is user-scoped.
- Retry / Retry All create a normal durable batch and therefore inherit the
  existing two-slot limit. Retry targets are capped at 2,000; the list renders
  the newest 500 rows and reports the true total.

---

## 4. UI and APIs

### Watchlist

- `Batch Download` creates the durable whole-watchlist batch server-side.
- Shows overall progress, completed/downloading/queued/failed/cancelled
  counts, remaining count, and the current item with byte progress.
- Shows per-item statuses; failed rows include the sanitized error.
- Terminal messages distinguish complete, completed with errors, and
  cancelled. Partial results state how many videos are in Undownloaded and
  link to `Settings → Undownloaded`.
- Retry failed retries only the failed videos through the same batch path.

### Settings

- New `Undownloaded` section at `/account/settings#undownloaded`.
- Thumbnail/title link, failure reason, attempts, last-failure and expiry
  times, Retry, Remove, Retry All.
- Retry progress is shown in the section with the same batch counts and
  current item; Cancel retry cancels only that retry batch.

### APIs

- `GET /api/undownloaded` — list + total (no-store).
- `DELETE /api/undownloaded/[videoId]` — manual Remove.
- `POST /api/download/batches` — create/dedupe a durable batch.
- `GET /api/download/batches?active=1` — active batches for resume.
- `GET /api/download/batches/[batchId]` — durable batch + live item view.
- `POST /api/download/batches/[batchId]/start` — idempotently mark running.
- `POST /api/download/batches/[batchId]/items/[itemId]/start` — atomic item
  claim + job allocation.
- `DELETE /api/download/batches/[batchId]` — cancel this batch's jobs only.
- Existing job status/cancel/stats routes remain owner-authenticated.

---

## 5. Render / resource safety

- Downloads stream with Node backpressure; there is no whole-file buffer,
  ZIP archive, temp full file, or unbounded in-memory body.
- Downloads never invoke FFmpeg and do not consume preview/remux slots.
- Transfers are capped at two active by default; the wait queue, per-user
  pending cap, start deadline, queue timeout, and runtime cap are all bounded.
- URL resolution has its own timeout in the MEGA API layer; ciphertext fetches
  use the shared keep-alive/timeout path.
- Batch DB reads are capped at 2,000; writes are chunked; terminal/retention
  snapshots are pruned. No background poller or cron is introduced.
- Graceful restart behavior: in-memory jobs disappear, and the next batch
  poll marks the affected items failed with a clear reason and records them
  in Undownloaded. It never upgrades an interrupted stream to completed.
- The durable batch itself survives a deploy; the browser can resume on the
  next Watchlist visit. The file transfer must be re-initiated by a browser
  response because browsers do not resume attachments automatically.

---

## 6. Regression coverage

### Focused download suite — `tests/unit/download.test.ts` (44 tests)

Includes:

- owner download, byte-exact original file, filename/MIME/Content-Disposition;
- auth 401, other-user 404, invalid id 400, missing row 404;
- Range: aligned, non-aligned, suffix, open-ended, 416, exact resumed slice;
- 2 MiB byte-exact stream and mid-file resume;
- tracked lifecycle queued -> running -> completed, progress, stats;
- start deadline for a browser that never starts the job;
- duplicate POST dedupe and new job after cancel;
- 10 concurrent downloads never exceed 2 active;
- truncated/short upstream fails the job, not completed;
- disconnected account 410, reauth 409, upstream 404/509/session errors;
- client abort cleanup (no hang, slot released);
- **no whole-file buffering** (first plaintext arrives while upstream is
  still gated);
- **client cancel mid-stream** frees the slot and creates no Undownloaded row;
- single failure -> Undownloaded, repeated failure increments attempts,
  success clears it;
- transient fetch retry once with a fresh URL;
- bounded g-URL cache under multiple videos;
- **duplicate GET for the same queued job is rejected instead of hanging**.

### Focused batch/Undownloaded suite — `tests/unit/download-batches.test.ts` (12 tests)

Includes:

- batch of 5: durable, duplicate-safe, every item completes;
- concurrent identical create requests produce exactly one batch (advisory
  lock);
- batch of 10 stays inside the two-slot concurrency bound;
- multiple failures do not stop the rest; each enters Undownloaded once;
- failed retry updates the record; successful retry removes it;
- Retry All reuses the batch path and respects concurrency;
- cancelling a batch never cancels an unrelated individual download;
- backend restart reconciles stale jobs to failed + Undownloaded, never
  completed;
- browser refresh requeues interrupted items and resumes to completion;
- active batches are listed for resume;
- Undownloaded duplicate updates, success clear, manual remove, expiry,
  restart persistence, and user isolation;
- late failure -> later success clears the row;
- a late Cancel on a completed batch does not rewrite `completed` history.

### Existing playback / shared-resource coverage (unchanged, passing)

- `tests/unit/media-route.test.ts`:
  - concurrent cold viewers share one probe;
  - concurrent viewers share one upstream job, a later viewer gets a fresh
    one;
  - **playback and a 5-download burst overlap in both directions**;
  - large byte-exact media range responses.
- `tests/unit/remux.test.ts` / preview tests:
  - multiple viewers, detach-to-zero grace, slot release, resume frontier;
  - timeline/sprite/VTT and montage planning/ffmpeg behavior;
  - preview rate limiting does not throttle normal playback.
- `components/ThumbImage.tsx` has one broken-image fallback; thumbnail repair
  remains the existing bounded queue.

### Full gates

```text
npm run test:unit          -> 793 pass, 0 fail, 0 skip
npm run test:integration   -> 30 pass, 5 skipped, 0 fail
npx tsc --noEmit           -> pass
npm run lint -- --quiet    -> 0 errors
npm run build              -> pass
```

The five skipped integration tests are credential-gated for a real MEGA
account; all download assertions use a fresh PostgreSQL test database and
genuinely megajs-encrypted ciphertext with a fake network boundary.

---

## 7. Deployment / migration

The new durable tables require the checked-in migration:

```bash
npx prisma migrate deploy
npx prisma generate
```

Apply the migration **before** deploying the application build. The migration
is additive only: it creates `DownloadBatch`, `DownloadBatchItem`,
`UndownloadedVideo`, indexes, and foreign keys; it does not alter existing
tables.

Recommended environment values (all optional; defaults shown):

```text
MAX_CONCURRENT_DOWNLOADS=2
MAX_QUEUED_DOWNLOADS=32
MAX_CONCURRENT_DOWNLOADS_PER_USER=10
UNDOWNLOADED_RETENTION_DAYS=7
```

No new worker, queue service, cron, or storage bucket is required.

---

## 8. Limitations / known boundaries

1. **Real-MEGA end-to-end was not run here.** The five credential-gated
   integration tests remain skipped. Real g-URL range behavior is modeled by
   a slicing fake; an upstream that ignores ranges is rejected honestly
   rather than silently mis-decrypted.
2. **Active transfers are process-local by design.** A Render restart/deploy
   interrupts bytes in flight; the durable batch reconciles them to failed +
   Undownloaded, never completed. Resuming re-initiates the transfer.
3. **Single-instance assumption.** Because the job registry is in-process, a
   multi-instance deployment needs sticky routing (or a future shared job
   store) so a batch's item-start and its attachment GET reach the same
   process. The current deploy target is a single Node service.
4. **The browser must remain open to drive a batch.** The server holds the
   durable accounting and jobs, but each file still needs a browser response.
   Closing the tab stops dispatch; revisiting Watchlist resumes the active
   batch and requeues interrupted items (bounded retries).
5. **Explicit batch Cancel is terminal.** It marks all active items cancelled
   and aborts only jobs with that batch's scope. It does not rewrite
   completed/with-errors history.
6. **Batch limit is 2,000.** The Watchlist selection is capped at 2,000; the
   Undownloaded list renders the newest 500 and Retry All can target up to
   2,000. Larger lists need additional batching in a future change.
7. **Progress is server-produced, not client-acknowledged disk completion.**
   `completed` means the full verified byte stream was produced by the server.
   Browsers generally do not auto-resume interrupted attachments; Range
   support is there for clients that request it.
8. **Large restart reconciliation is bounded but can be slow.** Up to 2,000
   item rows may be reconciled in one status request, including sequential
   Undownloaded upserts. This is capped and runs only on transition; it is not
   a per-poll cost in normal operation.
9. **No Playwright download e2e was added.** Multi-download browser permission
   prompts and real MEGA credentials make that environment-dependent;
   coverage is unit/integration-level plus the existing playback e2e suite.
10. **Stray iframes on a non-unload SPA navigation.** The runner releases the
   frames it owns on terminal/requeue; if a page is left without a full
   unload while transfers continue, the existing 13-hour tracked-frame safety
   TTL bounds them.

---

## 9. Files

**New**

- `lib/download-jobs.ts`
- `lib/download-batches.ts`
- `lib/undownloaded.ts`
- `lib/http-range.ts`
- `components/batchDownloadClient.ts`
- `components/UndownloadedSettings.tsx`
- `app/api/download/batches/route.ts`
- `app/api/download/batches/[batchId]/route.ts`
- `app/api/download/batches/[batchId]/start/route.ts`
- `app/api/download/batches/[batchId]/items/[itemId]/start/route.ts`
- `app/api/undownloaded/route.ts`
- `app/api/undownloaded/[videoId]/route.ts`
- `app/api/download/jobs/[jobId]/route.ts`
- `app/api/download/jobs/[jobId]/handler.ts`
- `app/api/download/stats/route.ts`
- `prisma/migrations/20261216000000_download_batches_undownloaded/migration.sql`
- `tests/unit/download-batches.test.ts`

**Modified (download-related)**

- `app/api/download/[videoId]/handler.ts`
- `app/api/download/[videoId]/route.ts`
- `app/api/media/[videoId]/handler.ts` (shared Range parser only)
- `app/watchlist/WatchlistActions.tsx`
- `app/account/settings/page.tsx`
- `app/video/[slug]/VideoActions.tsx`
- `components/downloadClient.ts`
- `components/VideoCardMenu.tsx`
- `components/ThumbImage.tsx`
- `lib/media/remux.ts`
- `prisma/schema.prisma`
- `tests/unit/download.test.ts`
- `tests/unit/media-route.test.ts`
- generated Prisma client files for the three new models

The working tree also contains pre-existing/unrelated modifications and
untracked files outside this scope; they were preserved. No commit or push was
made.
