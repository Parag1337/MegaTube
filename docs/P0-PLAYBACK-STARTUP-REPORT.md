# P0 Playback Startup & Preview Isolation Report

Date: 2026-12-16

## Objective

Make supported private video playback start consistently and quickly (cold and
warm), remain responsive while batch downloads run, and keep automatic
timeline/montage preview generation from competing with foreground playback or
downloads. Existing download jobs, batches, Undownloaded/Watchlist behavior,
retry/cancel flows, preview artifacts, and manual/admin preview generation are
preserved.

## Pipeline traced

`<video>` → `/api/media/[videoId]` (auth → DB/cache decision → MEGA session →
temporary download URL → 188-byte container probe/direct fetch or live remux job
→ decrypt → FFmpeg remux/init publication → first response byte/MB → browser
events → disconnect).

Every request carries one monotonic `StartupTiming` object. The safe log payload
contains only identifiers/numbers (`videoId`, `jobId`, `path`, `source`, bounded
`range`, subscriber count, status, stages, durations, byte counts). Session
material, keys, tokens, and signed MEGA URLs are never logged. Browser-side
`[player-timing]` logs mirror `loadedmetadata`, `canplay`, `play-request`,
`play`, `playing`, `error`, and retry-attempt resets.

## Root causes and fixes

1. **Automatic preview generation competed with playback**
   - Hoisted missing hover/timeline metadata triggered durable preview jobs and
     worker wakeups; sync also enqueued bulk preview jobs. Those jobs downloaded
     from MEGA and ran FFmpeg in the background alongside foreground playback.
   - Added the default-off master gate `PREVIEW_AUTO_GENERATE` (only
     `1/true/on/yes` enables it). `PREVIEW_DISABLED` remains the kill switch.
   - When off, meta returns existing ready artifacts but does not enqueue or
     wake workers (`auto_generation_disabled` / `auto-generation-disabled`), and
     sync enqueue is a no-op.
   - The worker claims only the manual priority band
     `[previewPriorityManual(), previewPriorityHover())` (default `[50, 100)`).
     Explicit admin "Generate Missing Previews" promotes pending/queued
     out-of-band jobs (sync below the floor and old auto hover jobs at/above the
     ceiling) into the manual band, so manual generation remains functional.
   - Preview implementation, artifacts, routes, and kill switch are preserved;
     existing preview implementation tests explicitly opt back in with
     `PREVIEW_AUTO_GENERATE=1`.

2. **MEGA session verification on every playback/session-cache reuse**
   - `openMegaSession()` performs an `a=ug` verification round trip (observed
     0.66–3.8 s on baseline runs) even for already-stored session material.
   - Added `openMegaSessionFast()` for playback/sync cache reuse (local
     reconstruction, no verification round trip). Connect/reconnect and
     `openMegaSession()` retain verification semantics.

3. **Serialized startup probes delayed first media byte**
   - Direct MP4 previously waited for the container probe before requesting the
     actual media range.
   - Expected-remux TS previously waited for the probe before starting the live
     remux job, and viewers joining an existing live job could issue a duplicate
     probe.
   - Now the direct range fetch starts concurrently with the probe (discarded
     only if bytes prove TS). Expected-remux starts or joins the live job before
     the probe: newly created jobs still probe concurrently and cancel the job if
     bytes prove MP4; joining an existing job skips the redundant probe. The
     prestart is ordered before probe creation to avoid simultaneous-viewer
     probe races.
   - Direct and live paths now mark unified `upstream-start`,
     `upstream-headers`, and `upstream-first-byte` timing stages. Direct
     decryptor errors still propagate to the response stream (MAC/decrypt
     failures are not swallowed). Timing stream observers are attached only
     after pipes/consumers are wired, so instrumentation cannot switch streams
     into flowing mode or drop bytes.

4. **Unclear bottleneck and error-path visibility**
   - Added `lib/media/startup-timing.ts` with derived stage durations, first-byte,
     first-MB, disconnect, error, and abort summaries; terminal emission is
     idempotent and suppresses later events. Error/abort returns across the
     handler are marked/finished, including HEAD, unknown size, malformed Range,
     preflight, admission, temp-budget, cold-seek timeout, and stream errors.
   - Warm-cache response path and cold-seek finished-cache fallback now retain
     accurate `path` vs `source` labels.

## Bottleneck determination (MEGA vs FFmpeg)

**MEGA is the dominant startup/throughput bottleneck; FFmpeg process overhead is
minor.**

Fresh measurements after the fixes (local database, real stored MEGA sessions
for accounts 1/14; range `bytes=0-` unless noted):

| Scenario / video | Result | Key timing evidence |
|---|---|---|
| Warm cache `177` (full range start) | 200, first byte **111 ms**, first MB **117 ms** | DB 104 ms, cache lookup 1 ms, headers→first byte 3 ms |
| Warm cache seek `177` (`bytes=50000000-50065535`) | 206, first byte **135 ms**, total 139 ms | DB 124 ms, cache lookup 1 ms, headers→first byte 7 ms |
| Cold direct MP4, unknown duration `401` (562 MB) | 206, first byte **3.01 s**, first MB **9.62 s** | session 2 ms, URL 699 ms, probe 2.15 s, upstream headers 2.20 s, decrypt first byte 2 ms |
| Cold direct MP4, unknown duration `217` (132 MB, slower network run) | 206, first byte **11.80 s**, first MB **15.06 s** | session 0 ms, URL 5.29 s, probe 6.38 s, upstream headers 6.50 s, first byte after headers 4 ms |
| Cold TS `5` (131 MB, first run) | 200 live, first byte **6.08 s**, first MB **8.96 s** | URL 745 ms, probe 1.48 s, upstream headers 1.55 s, FFmpeg spawn 3 ms, init 1 ms after spawn |
| Sequential resume `5` (preserved frontier 5.78 MB) | 200 live, first byte **4.38 s**, first MB **4.40 s** | URL 1.78 s, probe 1.99 s, upstream headers 2.28 s, FFmpeg spawn 9 ms, spawn→first output 144 ms |
| Dual viewer cold TS `94` (150 MB, concurrent A+B) | Both 200 live, first byte **8.27 s** | One shared job/probe; `upstream-headers` OK at +1.84 s after job start; both attached (`subscribers` 1 then 2); second viewer skipped probe/upstream/FFmpeg marks |

Earlier A/B measurements during this change (same code path, before the latest
reordering) confirmed the same direction:

- Cold MP4 `438`: headers/first byte ~4.85 s baseline → ~2.81 s after parallel
  prefetch/probe; session ~0.66–3.8 s baseline → ~1 ms after fast session.
- Cold TS `163`: first byte ~5.4 s baseline → ~3.27 s after; TS `3`: first byte
  ~14.4 s baseline → ~6.82 s after. These two ids already had preserved partial
  source prefixes, so their post-fix numbers are stated as measured, not fully
  cold.
- Warm `177` earlier post-fix run: first byte ~98 ms (latest run above shows the
  expected DB-bound variance).

Across all runs, FFmpeg spawn was **3–9 ms** and FFmpeg init publication added
**1–145 ms** after spawn/input; decryption first-byte latency was **0–5 ms**.
The larger `ffmpeg-spawn-start` → `ffmpeg-first-output` interval (0.14–5.2 s)
tracks MEGA plaintext delivery and first keyframe/fragment availability, not
FFmpeg process launch. No blind FFmpeg/concurrency increase was made.

## Preview isolation verification

- Default env (unset), empty, `0`, `false`, `off`, `no`, invalid values → auto
  generation OFF.
- `PREVIEW_AUTO_GENERATE=1/true/on/yes` (case/whitespace tolerant) → explicit
  opt-in.
- Auto-off meta with missing artifact: status `unavailable`, error code
  `auto_generation_disabled`, timeline reason `auto-generation-disabled`, zero
  durable jobs ensured, zero queue calls, zero worker wakeups.
- Auto-off meta with ready artifact: existing artifact still served (`ready`).
- Auto-off worker claims manual-band jobs only; sync/hover out-of-band rows stay
  parked.
- Manual promotion moves both below-floor sync rows and at/above-ceiling hover
  rows into the manual band; those jobs become claimable while auto remains off.
- `PREVIEW_AUTO_GENERATE=1` restores full automatic queue claims and sync
  enqueue.

## Regression and gate results

All assertions preserved; no tests weakened.

| Gate | Result |
|---|---|
| `npm run test:unit` | **805 pass, 0 fail** (includes 44 media-route playback tests, 25 preview-service tests, 21 source-acquisition tests, startup-timing, preview-isolation, mega-session-fast, download and download-batch suites) |
| `npm run test:integration` | **34 pass, 5 skipped (credential-gated), 0 fail** (includes preview-isolation 4/4) |
| `npx tsc --noEmit` | **exit 0** |
| `npm run lint` | **exit 0** (0 errors, 119 pre-existing warnings) |
| `npm run build` | **exit 0** |

Covered scenarios explicitly:

- Cold/warm playback and fast session reconstruction (`media-route`,
  `mega-session-fast`, real MEGA benchmarks).
- Large/unknown-duration direct files (`401`, `217`; all synced MP4 rows have
  unknown duration).
- Sequential playback/retry and resumable TS frontier (`source-acquisition`,
  `5` first vs resumed run).
- Range/seek: aligned, non-aligned, suffix, out-of-bounds 416, cold TS live seek,
  cold suffix through finished cache, warm cache seek, direct prefetch with
  exact Range; byte-exact plaintext assertions retained.
- Dual/concurrent viewers: one probe and one shared live job; joining viewer
  skips duplicate probe (real `94` and unit regression).
- Disconnect/abort: zero-subscriber grace cleanup, quiet 499/pre-aborted viewer,
  disconnect timing emission.
- Concurrent downloads while playback starts/streams: 5-download burst overlap
  test plus download/batch concurrency, retry, cancel, persistence, and
  Undownloaded regressions.
- Preview isolation and manual/admin promotion (unit + real PostgreSQL
  integration).

## Residual blockers / unvalidated items

- **Browser/Clerk-authenticated playback was not executed end-to-end in this
  environment.** Server handler benchmarks and client compile/lint/build pass,
  but `[player-timing]` browser event logs still need manual verification in a
  Clerk-authenticated browser session.
- Stored sessions for MEGA accounts `15` and `16` fail with `apiCode -16`; real
  measurements used accounts `1` and `14`. Account `16` owns videos `645–652`.
- Playback cache/prefix artifacts created or already present under
  `data/cache-media` were preserved. Some TS ids (`3`, `163`, `5`, `94`) have
  resumable prefixes from prior runs, so their later timings are resume-warm, not
  first-ever cold; untouched ids `217`, `401`, and first runs of `5`/`94` provided
  the fresh cold measurements above.
- Integration suite retains 5 credential-gated skips; unit/integration suites do
  not replace a live authenticated browser playback check.
- MEGA download-URL acquisition and upstream throughput remain the main latency
  drivers (seconds, variable by account/network); no further concurrency
  increases were applied because they would risk bandwidth contention and
  violate the minimal-fix constraint.
- Working tree includes pre-existing/unrelated dirty files and untracked files;
  they were left untouched. No commit or push was performed.
