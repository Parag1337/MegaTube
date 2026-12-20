# MegaTube — Performance Findings (measured)

All timings are from the running dev server (Turbopack dev mode unless noted) and live DB/logs on the Fedora host (16 cores, 15.6 GB RAM). Dev-mode numbers overstate production cost; treat them as upper bounds and relative signals, not prod benchmarks. Tags: **VERIFIED** = measured, **CONFIRMED BY CODE** = inspection, **SUSPECTED**.

## Baselines (VERIFIED)

| Surface | Measurement |
|---|---|
| DB size / rows | 14 MB total; 674 videos, 1312 preview jobs, 181 creators |
| Key queries @657 rows | slug lookup 0.05 ms (index); library page 0.36 ms; random MD5 order 0.99 ms; job claim 0.04 ms |
| `GET /` (signed-out landing, dev) | median 226 ms server; browser load 1.79 s, FCP 1.33 s |
| `GET /sign-in` | median 155 ms (dev) |
| `/api/preview/admin/stats` | median 37 ms (mostly 20 s stats cache) |
| `/api/auth/session` | median 37 ms (10 s memo) |
| Thumbs route | median 124 ms, p95 491 ms (cold heals dominate tail) |
| Prod bundle | `.next/static` 1.9 MB total, 42 JS chunks, largest 253 KB raw |
| Landing page scripts (signed-out) | 25 requests, ~352 KB by Content-Length; Clerk UI chunks ≈250 KB of that |
| Preview job (successful runs, n=493) | avg total 28.2 s = acquisition 18.9 s + ffmpeg 9.3 s; avg transfer 10.7 MB |
| Preview worker throughput (recent) | ~8 completions/10 min wall under contention; ~47 s/job pure processing |

## Playback startup (VERIFIED from `[media-startup]` logs, n=42 byte-serving events)

| Path | Median request→first-byte | Dominant stage |
|---|---|---|
| Direct MP4, cold | **2197 ms** | upstreamHeaders 1900 ms (MEGA storage response) |
| Remux cache hit | **12 ms** | — (auth+DB+sidecar only) |
| Live TS remux, cold | **4144 ms** | downloadUrl 928 ms + containerProbe 1486 ms + headers 1961 ms (overlapped) |

Plus, before the player even exists in HTML: video page awaits recommendation pools (`app/video/[slug]/page.tsx:101-107`, **CONFIRMED BY CODE**) — signed-in page HTML waits on 3 pool queries after the video+auth lookup.

## Findings by subsystem

### Homepage / library / search
- DB is **not** a bottleneck at this scale: every hot query is sub-millisecond to ~1 ms with working indexes (`Video_slug_key`, `megaAccountId_megaNodeId` unique, `sortOrder`, job runnable index). **CONFIRMED BY CODE**: library/search paginate in SQL (LIMIT/OFFSET after ordering, window COUNT), random uses DB-side MD5 ordering (top-N heapsort, 40 KB) — no fetch-all-ids.
- Client cost dominates: signed-out landing already pulls 25 scripts (~352 KB, Clerk UI the biggest share) although Clerk UI is only needed on auth routes (**CONFIRMED BY CODE**: `ClerkProvider` in root layout loads ClerkJS everywhere). FCP 1.33 s in dev on localhost.
- No virtualization: 24 cards/page is fine; raising `VIDEOS_PER_PAGE` multiplies DOM + observers linearly. Video page mounts ~48 cards (worst grid).
- Shell re-renders: query-string changes re-execute the whole `ShellContent` function body (sidebar/header/mobile JSX rebuilt; no `memo` anywhere in the app) — **CONFIRMED BY CODE**, cost SUSPECTED small at this scale; the children subtree should bail out on element identity.
- Thumbnail `<img>`s are lazy + async-decoded with fixed aspect containers (no CLS), but no `fetchPriority="high"` on priority thumbs and no `next/image` resizing — original PNGs up to 104 KB each are shipped as-is (**CONFIRMED BY CODE**; measured avg 65 KB).

### Playback (see main report §D for full trace)
- Cold direct-MP4 first byte ≈2.2 s median, ~86% in MEGA upstream headers — network/MEGA latency, not app CPU. URL cache (5 min) already removes most `a=g` cost (median downloadUrl stage 2 ms in samples).
- Every browser Range request repeats auth (10 s memo), an **unmemoized video DB lookup**, and a synchronous file-key decrypt — even on warm-cache hits (**CONFIRMED BY CODE**). Warm-cache total is still only ~12 ms locally, but against a remote DB this was historically ~400 ms/lookup.
- TS cold start ≈4.1 s median to init segment; bounds are 20 s preflight + 20 s init. Second faststart ffmpeg pass after EOF competes for CPU/disk with ongoing playback.
- Retry probe (`Range: bytes=0-0`) runs the full pipeline and can itself start/join remux jobs (**CONFIRMED BY CODE**); 17/138 logged media events were client-aborts, consistent with probe/range churn.
- Poster fetch races first playback for the same single-flight MEGA session on cold heal (**SUSPECTED** contention).

### Preview pipeline
- Successful-job split: acquisition 67% / ffmpeg 33%. Acquisition is bounded-window by design (avg 10.7 MB/job). Throughput is concurrency-1 by default; raising `PREVIEW_MAX_CONCURRENT` scales until MEGA throttling or CPU saturates — **accounts 15/14 already throttle** (see main report), so blind concurrency increases mostly buy 509s.
- Worker DB polling is 3 s when idle with advisory-lock claims; claim query is index-backed (0.04 ms). Heartbeats every ≤30 s. No polling pathology found.
- Disk: previews 73 MB @484 clips (+376 sprites); LRU cap 512 MB default — at ~400 KB/clip the cap binds around ~1200 previews, after which oldest evict and regenerate on demand (by design).
- CPU contention: preview ffmpeg + thumbnail repair + candidates + playback remux all share the same cores/ffmpeg binary with no global budget (**CONFIRMED BY CODE** — separate queues, no shared limiter). On this 16-core host it's invisible; on Mido it will matter.

### Thumbnails
- Serving: parallel auth+DB, local file stream, `private, max-age=3600, stale-while-revalidate=86400`; p95 491 ms is cold-heal (MEGA attribute fetch awaited in-request). Identity-stamp validation reads the whole file only when a stamp exists.
- Payloads healthy (avg 65 KB, max 104 KB). No resizing pipeline — a user-uploaded 5 MB image is transcoded to ≤1280px JPEG; frames ≤640px.
- Custom-override serving is one extra stat per request (first probe) — negligible.

### Frontend / React
- 36 client components; largest: PreviewManagement (865L), AppShell (741L), VideoCard (548L), PrivatePlayer (451L). No `next/dynamic` anywhere → Vidstack (~video page chunk) ships for public-embed pages too; dialogs statically imported by every card menu (render-null when closed, cost is parse-only).
- Polling: dashboard 5 s (2 req/5 s incl. jobs), MegaAccountsPanel 2 s while syncing + 1 s progress card, RandomThumbnailWatcher 3 s only when active, PrivatePlayer detectors 1–2 s. **No `document.hidden` gating anywhere** (**CONFIRMED BY CODE**) — background tabs keep polling.
- Hover meta: cache-hit = 0 requests; miss = 1 + up to ~15 polls/2 s for 30 s; failures are **not cached**, so hovering unsupported videos re-probes every time. In-flight meta fetch isn't aborted on pointer-leave (≤5 s timeout bounds it).
- Session context: one shared provider (fixed the old ~24×/page fan-out); per-card menu opens still fire 2 unshared membership fetches each.
- Location notifier now defers via microtask (fixed `useInsertionEffect`); residual risk is HMR double-patching the history methods (closure guard resets on module reload — **SUSPECTED**, cosmetic only).

### Network
- Clerk dominates cold page weight (~250 KB UI chunks + JS). Fonts: 2 families globally (mono likely waste on landing).
- No compression concerns locally (dev); prod Next gzip/brotli default applies. Long-cache headers are correct on thumbs/previews (private 1 h + SWR 86400 with versioned URLs for overrides); media streams are `no-store` (correct for auth-gated range traffic, at the cost of re-running auth+DB per range).
- Tailscale path adds no measurable latency locally (same-host proxy); the Android failure mode was cookie policy over HTTP, not bandwidth (see security report).

## What is NOT slow (verified)

PostgreSQL (all hot queries ≤1 ms at 674 rows), stats endpoint (37 ms median, cached), job claiming (0.04 ms), warm-cache playback (12 ms), thumbnail payloads, and the dashboard polling load (2 small requests/5 s).

## Priority optimizations (detail + risk in main report §N)

- **P1:** Stream video page HTML earlier (don't await recommendation pools before player markup); parallelize media-route auth+DB like the thumbs route; memoize video-row+decrypt per request burst; cache failures in hover-meta client.
- **P1:** Global ffmpeg/CPU budget shared by preview worker, repair, candidates, remux (protects playback on Mido).
- **P2:** `next/dynamic` for PrivatePlayer/dialogs; `fetchPriority="high"` on priority thumbs; pause polling on `hidden`; merge the two dashboard polls into stats payload.
- **P2:** Bound the media route's unbounded download-URL cache (download route already bounds at 256).
