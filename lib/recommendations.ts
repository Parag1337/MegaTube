/**
 * P2.0 product foundation: SIMPLE recommendation query primitives.
 *
 * This is deliberately NOT a recommendation engine: no AI, no embeddings,
 * no vector database, no ML ranking, no multi-factor scoring. Just reusable,
 * paginated, user-scoped database queries that the future Home feed and
 * Video page can call directly:
 *
 *   same creator  ->  title match (existing FTS infrastructure)  ->  random
 *
 * The ordering above is the whole "ranking": deterministic and
 * understandable. Every primitive excludes the current video, never leaks
 * another user's videos (all queries are scoped to the requesting user's
 * library + the public catalog), and reuses listRandomVideos instead of
 * duplicating randomization logic.
 */

import { prisma } from './db';
import { MEGA_ACCOUNT_STATUSES } from './megaAccounts';
import { listRandomVideos, searchVideosLiteral, serializeVideo } from './videos';
import { listRecentHistoryRefs } from './personal';
import { getCached, setCached, videoPoolsCacheKey } from './feedCache';
import { playbackOrPublicVideoFilter } from './vinovo/playback';

type SerializedVideo = ReturnType<typeof serializeVideo>;

/** Columns needed by serializeVideo(). */
const videoSelect = {
  id: true,
  slug: true,
  title: true,
  megaUrl: true,
  megaFilename: true,
  ownerUserId: true,
  thumbnail: true,
  thumbnailAvailable: true,
  fileSize: true,
  mimeType: true,
  duration: true,
  embedUrl: true,
  creatorId: true,
  creator: { select: { id: true, slug: true, name: true } },
  megaAccount: { select: { id: true, userId: true, label: true, status: true } },
} as const;

/**
 * Videos visible to ONE user: their own linked, non-disconnected MEGA
 * accounts plus the shared public catalog. Never another user's videos.
 */
function userLibraryScope(userId: string) {
  return {
    OR: [
      {
        megaAccount: {
          userId,
          status: { not: MEGA_ACCOUNT_STATUSES.DISCONNECTED },
        },
      },
      { ownerUserId: userId },
      { megaAccountId: null, ownerUserId: null },
    ],
  };
}

function clampLimit(limit: number): number {
  if (!Number.isFinite(limit)) return 12;
  return Math.max(1, Math.min(Math.floor(limit), 24));
}

// ---------------------------------------------------------------------------
// A. Same creator (excluding the current video)
// ---------------------------------------------------------------------------

/**
 * Videos from the same creator as the given video, newest first, excluding
 * the video itself. Returns [] when the video is not visible to the user or
 * has no creator assigned.
 *
 * Phase 1 perf: callers that already hold the video's creator id (e.g. the
 * video page, which just fetched the video and enforced visibility) may pass
 * it as `knownCreatorId` to skip the video-lookup query. Passing null is an
 * explicit "no creator" (returns []); omitting it keeps the lookup.
 */
export async function getSameCreatorVideos(
  userId: string,
  videoId: number,
  limit = 12,
  knownCreatorId?: number | null,
): Promise<SerializedVideo[]> {
  const take = clampLimit(limit);
  let creatorId: number | null;
  if (knownCreatorId !== undefined) {
    creatorId = knownCreatorId;
  } else {
    const current = await prisma.video.findFirst({
      where: { AND: [userLibraryScope(userId), { id: videoId }] },
      select: { id: true, creatorId: true },
    });
    if (!current) return [];
    creatorId = current.creatorId;
  }
  if (creatorId === null) return [];

  const rows = await prisma.video.findMany({
    where: {
      AND: [userLibraryScope(userId), playbackOrPublicVideoFilter(), { creatorId }, { id: { not: videoId } }],
    },
    select: videoSelect,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take,
  });
  return rows.map(serializeVideo);
}

// ---------------------------------------------------------------------------
// B. Title-related (reuses the existing search/FTS infrastructure)
// ---------------------------------------------------------------------------

/**
 * Videos related to a supplied title, using the existing searchVideosLiteral()
 * path (FTS5 trigram fast path + LIKE fallback) - no second search engine.
 * The title is matched literally (never parsed as boolean syntax), so titles
 * containing `&&`, `||`, `!` or parentheses are safe. Excludes the given
 * video ids. Deterministic search ranking is preserved.
 */
export async function getTitleRelatedVideos(
  userId: string,
  title: string,
  opts?: { excludeVideoIds?: number[]; limit?: number },
): Promise<SerializedVideo[]> {
  const take = clampLimit(opts?.limit ?? 12);
  const q = title.trim();
  if (!q) return [];
  const excluded = new Set(opts?.excludeVideoIds ?? []);

  // searchVideosLiteral() pages by videosPerPage(); walk pages until the limit is
  // filled (bounded: at most 3 pages - this stays a cheap primitive).
  const found: SerializedVideo[] = [];
  const seen = new Set<number>(excluded);
  for (let page = 1; page <= 3 && found.length < take; page++) {
    const result = await searchVideosLiteral(q, page, userId);
    if (result.items.length === 0) break;
    for (const item of result.items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      found.push(item);
      if (found.length >= take) break;
    }
    if (page >= result.totalPages) break;
  }
  return found;
}

// ---------------------------------------------------------------------------
// C. History-related (creator + title of recently watched videos)
// ---------------------------------------------------------------------------

/**
 * Given a user's recent history, find videos related to those watched
 * videos using only existing data (creator, title). Creator matches come
 * first (in watch-recency order), then title matches. Already-watched
 * videos and the optionally excluded ids are never returned.
 */
export async function getHistoryRelatedVideos(
  userId: string,
  limit = 12,
  opts?: { excludeVideoIds?: number[] },
): Promise<SerializedVideo[]> {
  const take = clampLimit(limit);
  const refs = await listRecentHistoryRefs(userId, 5);
  if (refs.length === 0) return [];

  const excluded = new Set([...refs.map((r) => r.videoId), ...(opts?.excludeVideoIds ?? [])]);
  const found: SerializedVideo[] = [];
  const seen = new Set<number>(excluded);
  const push = (v: SerializedVideo) => {
    if (seen.has(v.id)) return;
    seen.add(v.id);
    if (found.length < take) found.push(v);
  };

  // Phase 3: both phases used to run their per-ref queries SEQUENTIALLY
  // (up to 5 creator queries + up to 5×3 title-walk queries one round trip
  // at a time — the dominant cost of a cold Home feed build over a remote
  // database). The per-ref queries are independent; only the MERGE order
  // was sequential. Launch each phase's queries concurrently (one wave per
  // phase, two waves total) and merge in ref order exactly as the old loop
  // did: same rows (each per-ref query is unchanged, take capped at the
  // maximum it could ever consume — truncation happens at merge time), same
  // push order, same early-stop, identical output.
  const creatorQueries = refs
    .map((ref) => (ref.creatorId === null ? null : ref))
    .filter((ref): ref is NonNullable<typeof ref> => ref !== null)
    .map((ref) =>
      prisma.video
        .findMany({
          where: {
            AND: [
              userLibraryScope(userId),
              playbackOrPublicVideoFilter(),
              { creatorId: ref.creatorId },
              { id: { notIn: [...excluded] } },
            ],
          },
          select: videoSelect,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take,
        })
        .then((rows) => rows.map(serializeVideo)),
    );

  for (const rows of creatorQueries) {
    if (found.length >= take) break;
    for (const row of await rows) push(row);
  }
  if (found.length >= take) return found;

  // Then title matches per watched video. The exclusion set here is the
  // merged creator matches (matching the old loop's `seen` at this point);
  // rows claimed by an earlier title ref are skipped at merge time, which
  // is equivalent to excluding them in the query — the engine's ordering
  // does not depend on the exclusion set, only on which rows are filtered
  // out of it.
  const titleSeen = new Set(seen);
  const titleQueries = refs.map((ref) =>
    getTitleRelatedVideos(userId, ref.title, {
      excludeVideoIds: [...titleSeen],
      limit: take,
    }),
  );
  for (const related of titleQueries) {
    if (found.length >= take) break;
    for (const v of await related) push(v);
  }

  return found;
}

// ---------------------------------------------------------------------------
// D. Random discovery (reuses the optimized random-video implementation)
// ---------------------------------------------------------------------------

/**
 * Random discovery slice. Thin wrapper over listRandomVideos() - the
 * existing ID-shuffle implementation - so randomization logic exists once.
 * The seed controls the ordering (same seed = same order, stable paging).
 */
export async function getRandomDiscovery(
  userId: string,
  limit = 12,
  seed = '',
): Promise<SerializedVideo[]> {
  const take = clampLimit(limit);
  const result = await listRandomVideos(userId, 1, seed);
  return result.items.slice(0, take);
}

// ---------------------------------------------------------------------------
// E. Video-page pools, cached (Phase 2 perf)
// ---------------------------------------------------------------------------

export interface VideoPools {
  title: SerializedVideo[];
  creator: SerializedVideo[];
  random: SerializedVideo[];
}

/**
 * The three recommendation pools for one video page, resolved concurrently.
 *
 * Results are cached per (user, video) for 30s: revisits (back-navigation,
 * tab switches) skip ~7 queries. Safe: pools are deterministic functions of
 * (user library, video) - history plays no role here - and the key is
 * user-scoped. Invalidated by sync completion, creator assignment changes,
 * and creator renames/deletes (see lib/feedCache.ts).
 */
export async function getVideoPools(
  userId: string,
  video: { id: number; title: string; creatorId: number | null },
): Promise<VideoPools> {
  const key = videoPoolsCacheKey(userId, video.id);
  const cached = getCached<VideoPools>(key);
  if (cached) return cached;

  const [title, creator, randomPages] = await Promise.all([
    getTitleRelatedVideos(userId, video.title, {
      excludeVideoIds: [video.id],
      limit: 24,
    }),
    getSameCreatorVideos(userId, video.id, 24, video.creatorId),
    // Two pages of the deterministic shuffle: the creator section and
    // Discover together can claim up to ~48 videos, so one 24-page pool
    // would starve Discover on larger libraries.
    Promise.all([
      listRandomVideos(userId, 1, `related-${video.id}`),
      listRandomVideos(userId, 2, `related-${video.id}`),
    ]),
  ]);
  const pools: VideoPools = {
    title,
    creator,
    random: randomPages.flatMap((r) => r.items),
  };
  setCached(key, pools);
  return pools;
}

// ---------------------------------------------------------------------------
// Combined: "give me related videos" for one video page
// ---------------------------------------------------------------------------

/**
 * The single call the future Video page needs: same-creator videos first,
 * then title matches, then random discovery to fill up to `limit`.
 * Deterministic, user-scoped, current video always excluded. Returns []
 * when the video itself is not visible to the user.
 */
export async function getRelatedVideos(
  userId: string,
  videoId: number,
  limit = 12,
): Promise<SerializedVideo[]> {
  const take = clampLimit(limit);
  const current = await prisma.video.findFirst({
    where: { AND: [userLibraryScope(userId), { id: videoId }] },
    select: { id: true, title: true, creatorId: true },
  });
  if (!current) return [];

  const found: SerializedVideo[] = [];
  const seen = new Set<number>([videoId]);
  const push = (v: SerializedVideo) => {
    if (seen.has(v.id)) return;
    seen.add(v.id);
    if (found.length < take) found.push(v);
  };

  for (const v of await getSameCreatorVideos(userId, videoId, take)) push(v);

  if (found.length < take) {
    for (const v of await getTitleRelatedVideos(userId, current.title, {
      excludeVideoIds: [...seen],
      limit: take - found.length,
    }))
      push(v);
  }

  if (found.length < take) {
    // Deterministic per-video seed so the "discover" tail is stable.
    for (const v of await getRandomDiscovery(userId, take, `related-${videoId}`)) push(v);
  }

  return found.slice(0, take);
}
