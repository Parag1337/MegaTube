# MegaTube — Architecture Overview

Evidence tags: **VERIFIED** (measured/observed), **CONFIRMED BY CODE** (inspection), **SUSPECTED** (needs runtime confirmation).

## System context

Single Next.js 16.3.4 / React 19.2.8 server (Node runtime), PostgreSQL via Prisma 7, Clerk for identity, MEGA as the sole origin store for video bytes, local filesystem for all generated artifacts. One OS process hosts: HTTP server, preview worker, sync scheduler, random-thumbnail processor, and all maintenance loops (`instrumentation.ts:14-68`). There is no Redis/queue service, no external monitoring, and no CDN.

## Application architecture

```
Android Chrome / desktop browser
        │
        ▼
┌──────────────────────────────────────────────────────────────┐
│ Next.js server (single Node process, dev:https on :3000)     │
│                                                              │
│  proxy.ts ─ Clerk middleware (protects 4 page subtrees only) │
│      │                                                       │
│  app/layout.tsx ─ ClerkProvider + ThemeProvider + AppShell   │
│      │                                                       │
│  Pages (Server Components)        API routes (54 files)      │
│  /  /library /search /video/[slug] ├─ media/thumbs/preview   │
│  /creator(s) /account/**          ├─ videos/creators        │
│      │                            ├─ mega accounts + sync   │
│      ▼                            ├─ download + batches     │
│  lib/videos.ts · lib/search.ts    ├─ saved/watchlist/history│
│  lib/homeFeed.ts · lib/personal.ts│                         │
│      │                            └─ auth (legacy, Clerk-first fallback)
│      ▼                                                       │
│  lib/auth.ts getCurrentUser() ──► lib/clerkUser.ts ──► Clerk │
│      │                    └─────► legacy Session cookie      │
│  lib/db.ts (Prisma + pg Pool, max 25, keepalive warmer)      │
└──────┬──────────────────┬───────────────────┬────────────────┘
       ▼                  ▼                   ▼
  PostgreSQL (14 MB)   MEGA (megajs)     Filesystem
  674 videos           4 accounts        .storage/ (previews,
  1312 preview jobs    a=g / a=f API     thumbs/custom/candidates)
  657 eligible         storage nodes     data/thumbs, data/cache-media
```

Key entry points: `instrumentation.ts` (startup sequence: network resilience → DB identity → orphan sweeps → media-cache maintenance → preview maintenance → preview worker → random-thumbnail resumer), `proxy.ts:16-27`, `app/layout.tsx:22-54`. The MEGA **sync scheduler is started by import side-effect** (`lib/sync/index.ts:9-13`), only when a mega-accounts route is loaded — **CONFIRMED BY CODE** coupling worth noting (§B of main report).

## Video playback (private)

```
Click video ─► GET /video/[slug] (server: video+auth in parallel,
               then recommendation pools awaited before HTML ships)
        │
        ▼
components/PrivatePlayer.tsx (Vidstack, src=/api/media/<id>, poster=thumbs/<id>)
        │  browser Range requests
        ▼
app/api/media/[videoId]/handler.ts
  auth → DB video+account → ownership 404 check → fileKey decrypt
        │
        ├─ warm remux cache hit ──► local file range stream (~12 ms to first byte)
        │
        ├─ direct MP4 ──► withMegaSession (cached, single-flight)
        │                 → a=g download URL (5-min cache)
        │                 → container probe (188 B, verdict-cached, overlapped)
        │                 → MEGA range fetch → megajs CTR decrypt → browser
        │
        └─ TS / non-faststart ──► live remux job (lib/media/remux.ts):
                                  slot (≤2) → bounded MEGA download teed to
                                  .ts.part + ffmpeg (−c copy, fMP4) →
                                  .live.spool broadcast → after EOF a second
                                  ffmpeg pass writes faststart cache MP4
```

Public catalog (`megaAccountId = null`): plain MEGA embed iframe (`components/MegaPlayer.tsx`) — no server media path at all. Download route shares session/`a=g`/decrypt machinery but never remuxes and has its own URL cache.

## Preview generation

```
Sync completes / hover meta / admin Generate / startup reconcile
        │  idempotent inserts (unique idempotencyKey per video+fingerprint+version)
        ▼
PostgreSQL PreviewGenerationJob (pending)
        │  claim: advisory lock + FOR UPDATE SKIP LOCKED + lease/heartbeat/deadline fencing
        ▼
Worker slots (PREVIEW_MAX_CONCURRENT, default 1)
  stages: acquiring → scene-selection → timeline → encoding → publishing
        │  bounded MEGA windows (warm cache → TS prefix → sparse MP4)
        │  → ffmpeg (libopenh264 preferred, libx264 fallback) 640×360/350×640, ≤24fps, ~450kbps, silent, faststart
        ▼
.storage/previews/<id>.preview.mp4  (+ .sprite.jpg, .metadata/<id>.json sidecar, atomic rename)
        │
        ▼  served owner-only via /api/preview/[id] with identity re-validation on every read
Hover: VideoCard → 600 ms dwell → singleton coordinator → meta poll → muted looping <video>
```

## Thumbnail architecture

```
Sources (priority at serve time):
 1. Custom override    .storage/custom-thumbnails/<id>.jpg   (DB flag thumbnailOverrideAt)
 2. Automatic file     data/thumbs/<id>.png|jpg + <id>.thumb.json identity stamp
                        (MEGA `fa` attribute fetched at sync, or frame-repair extraction)
 3. On-demand heal     thumbs route fetches MEGA attribute when no file exists
Identity: stamp {videoId, megaNodeId, md5} written by every writer; route refuses
stamped-but-mismatched files and re-heals. Repair refuses to overwrite step 1.
Candidates (Change Thumbnail dialog): .storage/thumb-candidates/<id>/ manifest-gated cache.
```

## Background processing

```
PostgreSQL job tables (PreviewGenerationJob, RandomThumbnailJob, DownloadBatch*)
        ▲ enqueue from sync / hover / admin / dialog
        │
In-process loops (instrumentation): preview worker slots · sync scheduler (60 s)
media-cache maintenance · preview maintenance · pool keepalive (60 s)
        │
Dashboard polling (5 s) reads stats/jobs APIs → stats are artifact-verified, current-version scoped
```

Download *transfers* are process-local (`lib/download-jobs.ts`); only their accounting (`DownloadBatch*`) is durable.

## Authentication

```
Browser ─► Clerk (pk_test, eternal-insect-4822.clerk.accounts.dev)
   handshake sets __session/__clerk_db_jwt Secure cookies on the APP origin
proxy.ts protects /library /watchlist /search /account pages only;
every API route and the remaining pages self-enforce via getCurrentUser():
   Clerk session → internal User (link by clerkUserId, then verified email)
   └─ fallback: legacy session_token cookie (PBKDF2 password accounts)
HTTPS origin is REQUIRED for non-localhost hosts (Secure cookies are
rejected over HTTP IPs) — see security/performance findings.
```

## Synchronization

```
MEGA account ─► a=f c=1 node tree (lib/mega/nodes.ts)
  ─► filename parsing (lib/titles.ts) ─► reconcile plan by megaNodeId (lib/sync/reconcile.ts)
  ─► DB upserts (new videos: thumbnail fetch w/ identity stamp queued) 
  ─► post-sync hooks: preview enqueue (priority 10) + thumbnail repair queue
Scheduler ticks every 60 s for due accounts; per-account queue is serial.
```

## Duplication / coupling hotspots (CONFIRMED BY CODE)

- Data-dir resolution re-implemented in ≥5 places with different precedence (`data/thumbs` hard-coded ×3 + one `THUMBS_DIR` variant; media-cache dir duplicated verbatim in two modules; preview/custom/candidates each re-derive `.storage`); `MEGATUBE_DATA_DIR` is honored only by preview/thumbs-custom paths.
- Visibility-scope SQL spelled 3× in `lib/videos.ts` instead of reusing one helper.
- Near-duplicate duplicates routes (`app/api/mega/duplicates/` vs `accounts/[id]/duplicates/`) share copied helpers/logic.
- 401/owner-404 boilerplate re-implemented in every handler (66× “Not authenticated.”).
- `lib/media/remux.ts` (2816 lines) and `lib/preview/jobs.ts` (1670 lines) are concentration points: playback, caching, eviction, and spooling in one module; queue store + claim protocol + stats + reconcile in another.
