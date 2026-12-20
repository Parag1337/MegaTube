# MegaTube — Feature Recommendations (genuinely new capabilities only)

Scope note: playback (incl. skip/resume-less controls, keyboard shortcuts), collections/favourites, duplicate detection, recommendations, search, creator pages, mobile UX, random discovery + Start Video, recently-added feed, thumbnail frame-pick/upload/random, preview generation + Preview Manager **already exist** and are not re-recommended. Each item below names the real problem it solves, complexity, resource cost, and fit.

## Library productivity

### F1. Bulk metadata editing (multi-select rename/creator/thumbnail)
- **What:** checkbox multi-select in Library/Search/Creator grids → bulk dialog for creator assignment, title cleanup, thumbnail reset (clear custom overrides), watchlist/save.
- **Why:** today every metadata change is per-video (card menu / detail page). With 657 videos and sync-discovered creators, one-by-one curation is the main ongoing chore; bulk creator assignment alone saves hours after each new account sync.
- **Complexity:** Moderate (selection state + existing per-video endpoints behind a bounded-concurrency client loop, or one batch endpoint reusing services). **Resources:** negligible. **Fit:** high — services already owner-scoped per video.

### F2. Saved searches as smart collections
- **What:** pin a search query (the boolean/FTS language already supports rich filters) as a named collection that re-evaluates live; show in sidebar.
- **Why:** users build the same filtered views repeatedly (creator + size + unwatched). Saved folders exist but are manual membership; smart rules need zero upkeep as library grows.
- **Complexity:** Low-Moderate (store query string per user; render via existing search path). **Resources:** one query per view, same as search. **Fit:** high.

### F3. Creator merge/cleanup tools
- **What:** in Creators admin: merge two creators (move videos, keep alias), bulk-assign unassigned videos by parsed-filename suggestion review queue.
- **Why:** sync-time creator guessing from filenames will mis-assign over time; today fixes are per-video. Mis-assignment compounds silently.
- **Complexity:** Moderate (merge = transaction over Video.creatorId + alias table). **Resources:** negligible. **Fit:** high.

## Discovery

### F4. Random with filters (+ “surprise me” scoped Start Video)
- **What:** on the Shuffle page, optional creator/duration/size filters applied to both the random listing and Start Video pick (server-side, same MD5-seed mechanism + filter params).
- **Why:** pure-uniform random over 657 videos repeatedly surfaces the same franchises; scoped randomness (“random unwatched >30min by Creator X”) is the discovery mode users actually wantvariations of.
- **Complexity:** Low (filter clause already exists for search; random-one endpoint gains the same predicate). **Resources:** negligible. **Fit:** very high.

### F5. “Because you watched” rail hardening + similarity by metadata
- **What:** recommendations already exist (same-creator/title/history pools). Add duration/size/codec-aware similarity using fields already stored, and a “More like this” explanation label.
- **Why:** current pools are title-token based; same-runtime/same-format similarity is a better backup signal when titles share nothing.
- **Complexity:** Low (query-side). **Resources:** negligible. **Fit:** high. (Not a new recommender — a signal addition.)

## Personalization

### F6. Home feed customization (section toggles/order, per user)
- **What:** settings to show/hide/reorder home sections (Continue none — resume not required; Recently added, Top creators, Random strip, Recently watched).
- **Why:** home feed is one-size; the quota composer already parameterizes sections, so this is a prefs surface, not new machinery.
- **Complexity:** Low. **Resources:** negligible. **Fit:** high.

### F7. Viewing analytics (local, private)
- **What:** per-user stats from existing WatchHistory: watch-time by creator/duration, completion-ish signals, library growth. Dashboard page, computed on read.
- **Why:** history data is collected but never shown back; it's the cheapest personalization signal available and users like seeing it. No tracking beyond own DB.
- **Complexity:** Low-Moderate (aggregations + one page). **Resources:** negligible at this scale. **Fit:** medium-high.

## Administration

### F8. Account health centre
- **What:** one page: per-MEGA-account status, last sync outcome/duration, session expiry risk, video counts, last error — from fields already stored (`lastSyncMeta`, statuses, failure counters).
- **Why:** today account trouble surfaces as scattered sync errors and preview failures (the Dec-16 outage pattern). A health view turns “why is everything failing” into a 5-second answer.
- **Complexity:** Low (read-only aggregation of existing columns + sync logs). **Resources:** negligible. **Fit:** very high. **This is the single best administration addition.**

### F9. Storage analytics + budget controls
- **What:** disk usage by store (previews, sprites, remux cache, thumbs, candidates, custom), with the existing LRU caps surfaced and editable; orphan counts (395 stale thumbs, old-version sidecars).
- **Why:** cache-media alone is 2.7 GB of a 5 GiB cap that nobody can see today; on Mido's smaller disk this becomes operationally necessary, not nice-to-have.
- **Complexity:** Low-Moderate (fs walks bounded like existing store stats). **Resources:** negligible. **Fit:** very high for Mido.

### F10. Unified Activity Centre
- **What:** one feed merging sync outcomes, preview job failures (current-version), random-thumb failures, download failures — replacing four separate places errors hide today.
- **Why:** failures currently require knowing which dashboard to open; the Dec-16-style mass failure was invisible until preview stats were inspected manually.
- **Complexity:** Moderate (read-model union over existing tables). **Resources:** negligible. **Fit:** high.

## Intelligent capabilities (feasibility, honestly scoped)

### F11. Smarter thumbnail/candidate selection (near-duplicate + darkness scoring)
- **What:** reuse preview scene signatures to rank candidate frames and auto-suggest the best poster for videos whose MEGA thumb is a placeholder (38 known cases).
- **Why:** placeholder posters are the known remaining thumbnail-quality gap; the machinery (signatures, brightness) already exists.
- **Complexity:** Low (reuses `probeSceneSample` signatures; batch job optional). **Resources:** small CPU. **Fit:** high.

### F12. Semantic search — feasible but not yet worth it
- **Reality check:** local embeddings (e.g. a small multilingual model via onnxruntime) over 657 titles/creators is cheap to compute, but title-only semantics add little over the existing boolean+FTS ranking; value appears only with subtitle/description text, which the library doesn't have. **Recommendation: defer** until there's richer text (e.g. extracted subtitles); revisit then. Complexity moderate, payoff currently low.

### F13. Auto-categorization suggestions (creator/title hygiene)
- **What:** nightly/weekly suggestion list: likely-duplicate titles (beyond exact duplicates finder), inconsistent creator spellings, missing durations — as review queues, never auto-applied.
- **Why:** sync-generated metadata drifts; suggestions catch it in bulk instead of per-video.
- **Complexity:** Moderate (reuse `lib/duplicates.ts` heuristics + string clustering). **Resources:** negligible. **Fit:** medium.

## Explicitly not recommended now

- Multi-user tenancy hardening beyond S1/S2 fixes (the app is single-owner by design; see security report).
- External object storage / CDN for previews (local store is correct for the deployment shape).
- A recommendation ML service (pools + F5 signals suffice at this scale).
- Transcoding library (remux cache already covers playback compatibility; originals stay authoritative).
