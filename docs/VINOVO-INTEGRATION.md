# VINOVO Integration — MEGA Mirror for Playback

Branch: `vinovo-integration` (not merged, not pushed).
Status: implemented and unit/integration tested; bulk migration is
durable and resumable (see "Migration state" — progress is whatever the
Settings dashboard / `VinovoMapping` table currently shows, never a
hardcoded number).

## Architecture

```
MEGA (permanent originals, never modified/deleted)
  └─ MegaTube DB (Video rows, synced from MEGA as before)
       └─ VinovoMapping (1:1 per Video, source fingerprint, status)
            └─ VINOVO (playback copies; embed URL on the video page)
```

- MEGA remains the source of truth and backup. Nothing in this feature
  deletes, moves, or modifies a MEGA file. VINOVO files are also never
  deleted by synchronization.
- Home, search, library, creator pages, and recommendations only surface
  private videos whose mapping is `COMPLETED` with a VINOVO filecode +
  embed URL. The shared public catalog (`megaAccountId = null`, legacy
  `embedUrl`) is unchanged.
- A private video page plays the VINOVO embed when ready; otherwise it
  shows an honest not-ready explanation. There is no MEGA playback
  fallback (`PrivatePlayer`/media streaming remains for thumbnails,
  previews, and downloads).
- Migration defaults to **paused** per user. Start/Resume in
  Settings → VINOVO Mirror unpauses and queues everything not mirrored.

## Proof of concept (live API, video 61, 2.3 MB)

Script: `scripts/vinovo-poc.ts <videoId> [a|b|both]` (re-runnable).

### Approach A — remote upload from MEGA URL: NOT viable
- `GET /upload/url` with a MEGA share URL (`mega.nz/file/...`): VINOVO
  job stayed `working` at 507,904 bytes for ~1 hour (the share URL is an
  HTML page, not media).
- With a fresh short-lived MEGA temporary download URL (`a=g g=1`): the
  remote job immediately went to `error` with 0 bytes. Even if it had
  transferred, that URL serves AES-CTR **ciphertext**, not playable media.
- Conclusion: remote upload cannot migrate private MEGA files. The
  client still implements the documented remote endpoints (verified
  response parsing, including the live nested `result.result` shape),
  but migration does not use them for MEGA sources.

### Approach B — decrypt-download locally, stream-upload: VERIFIED
- Downloaded video 61 via megajs decrypt to a temp file (byte-exact
  2,348,576 bytes; ffprobe: valid MP4, 30.016 s).
- Uploaded via `GET /upload/server` + multipart POST → filecode
  `p88qopgyuk7vkk`; `/file/info` reported `status 200, canplay true`;
  `/file/check` reported `Active`.
- VINOVO's extracted `single_img` frame matches a locally extracted
  frame of the decrypted source (same scene/content).
- Note: VINOVO re-encodes on processing — it reports a processed size
  (5,580,235 bytes for this clip), so account `storage_used` grows by
  the processed size, not the source size. Quota limits are not exposed
  by `/account/info`; watch storage in the dashboard during bulk runs.
- `vinovo.to` was not directly reachable from the test network
  (timeouts), while `vinovo.si` and the `*.vincdn.net` CDN responded;
  in-browser embed playback uses `vinovo.to/e/<filecode>`.

## Implementation map

| Area | Files |
|---|---|
| Client (server-only) | `lib/vinovo/client.ts` (account, upload server, streaming multipart upload, remote upload, file check/info/image, folder create; 10 req/s sliding-window limiter; timeouts) |
| Config/errors/URLs | `lib/vinovo/config.ts`, `errors.ts` (key/URL redaction), `url.ts` (VINOVO host validation incl. `*.vincdn.net` images), `fingerprint.ts` |
| Schema | `prisma/schema.prisma` (`VinovoMapping`, `VinovoSyncState`), migration `20261218120000_vinovo_integration` |
| Service | `lib/vinovo/service.ts` — scan/reconcile, claim (SKIP LOCKED, lease-fenced), heartbeat, complete/fail with retry budget + backoff, lease recovery, verification sweep, dashboard snapshot |
| Worker | `lib/vinovo/worker.ts` — in-process loop started from `instrumentation.ts` (same guarded pattern as MEGA sync + preview workers; DB leases make multi-process claims safe). Decrypts to `data/vinovo-tmp` (disk-backed), streams upload, polls processing until `/file/info` ready **and** `/file/check` Active, always deletes the temp file |
| API | `GET /api/vinovo`, `POST /api/vinovo/account`, `POST /api/vinovo/actions` (`scan|start|pause|resume|retry`) |
| UI | `components/VinovoSettings.tsx` in Settings — VINOVO-reported vs MegaTube-calculated sections, progress, active uploads, actions |
| Playback filter | `lib/vinovo/playback.ts` helpers applied in `lib/personal.ts`, `lib/videos.ts` (library/random/search/creator), `lib/recommendations.ts`, home empty-state in `app/page.tsx`, video page in `app/video/[slug]/page.tsx` |

Statuses: `NOT_UPLOADED → QUEUED → UPLOADING → PROCESSING → COMPLETED`;
failures → `NEEDS_RETRY` (backoff) or `FAILED` (budget exhausted, manual
retry resets); verification finds a missing copy → `MISSING → QUEUED`.

Idempotency: one mapping per video (DB unique); scan only writes when
the source fingerprint (node + size + MEGA timestamp) changes or the
state transitions; claims are lease-fenced; a failed re-upload never
clears a previously completed copy's filecode before its replacement is
verified (scan reset on source change orphans the old VINOVO copy — it
is never deleted).

## Configuration (env)

See `env.example` → VINOVO section. Key knobs: `VINOVO_API_KEY`
(required, server-only), `VINOVO_CONCURRENCY` (default 1, max 4),
`VINOVO_SYNC_INTERVAL_MS` (default 5 min), `VINOVO_TEMP_DIR`
(default `./data/vinovo-tmp`), `VINOVO_WORKER_DISABLED=1` to disable.

## Testing (what was actually verified)

- **Unit (mocked)** — `tests/unit/vinovo-client.test.ts`: envelope
  parsing for all endpoints, nested remote-upload shape, multipart
  upload against a temp file, upload-server/filecode/URL validation,
  rate limiter, fingerprint, playback helpers, error sanitization.
- **Integration (isolated DB)** — `tests/integration/vinovo-service.test.ts`:
  scan idempotency, claim fencing between workers, retry budget/backoff,
  lease recovery, fingerprint-change reset, verification sweep with a
  fake client, dashboard separation of reported vs calculated values.
- **Existing suite** — full unit suite passes (819 tests at time of
  writing) after updating discovery-surface fixtures to seed COMPLETED
  mappings via `markVideosPlaybackReady` in `tests/unit/helpers/test-db.ts`
  (the new intended behavior, not weakened assertions).
- **Live API** — `scripts/vinovo-poc.ts`: Approach A failure modes and
  Approach B success described above.
- **Not tested live**: >1 GB files end-to-end (largest in library is
  ~0.84 GB), VINOVO storage quota behavior at full-library scale,
  embed playback in a real browser from `vinovo.to` (network-blocked
  from the test host; `vinovo.si` answered), multi-process worker
  contention (lease logic is unit-tested only).

## Bulk migration runbook

1. Settings → VINOVO Mirror → **Scan MEGA library** (enqueues normal
   MEGA sync + mapping reconcile), then **Start migration**.
2. Progress is durable in `VinovoMapping`; restarting the server resumes
   (expired leases recover to `NEEDS_RETRY`).
3. **Pause** stops new claims (in-flight attempt finishes). **Retry
   failed uploads** resets FAILED/NEEDS_RETRY budgets.
4. Completion = every discovered video is `COMPLETED` (verified) or
   explicitly `FAILED` with a recorded reason — never "submitted".
   The dashboard shows discovered/uploaded/pending/failed/retry as
   MegaTube-calculated counts, separate from VINOVO-reported storage.
