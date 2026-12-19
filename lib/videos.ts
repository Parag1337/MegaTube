/**
 * Server-side data access for videos and creators.
 * (Prisma client is Node-only; these functions are used in Server
 * Components / route handlers, never in client components.)
 *
 * VISIBILITY MODEL
 *   - Private videos (megaAccountId != null) belong to a MegaAccount and are
 *     ONLY visible to the website user who owns that account. Every public
 *     query below is therefore explicitly scoped to `megaAccountId: null`.
 */

import { prisma } from './db';
import { videosPerPage } from './config';
import { MEGA_ACCOUNT_STATUSES } from './megaAccounts';
import { Prisma } from '../generated/client';
import {
  SearchNode,
  SearchSyntaxError,
  buildSearchFilterSql,
  buildSearchPrismaWhere,
  buildSearchRankSql,
  literalSearchNode,
  parseSearchQuery,
} from './search';
import {
  playbackOrPublicSql,
  playbackOrPublicVideoFilter,
  playbackReadyVideoFilter,
} from './vinovo/playback';
import { titleFromFilename } from './titles';
import { isAllowedVinovoImageUrl } from './vinovo/url';

/** Display-only cleanup: underscores become spaces, whitespace normalized. */
function cleanDisplayName(value: string): string {
  return value.replace(/_+/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Display title cleanup (stored title/filename are never modified):
 * de-underscore, and — only when the stored title is still filename-derived
 * (raw stem or cleaned-filename form) — strip a leading creator-name prefix
 * so the creator is not repeated in the title (it is shown separately).
 */
function cleanDisplayTitle(
  title: string,
  megaFilename: string,
  creatorName: string | null,
): string {
  const cleaned = cleanDisplayName(title);
  if (!creatorName) return cleaned;
  const rawStem = megaFilename.replace(/\.[^.]+$/, '');
  const filenameDerived =
    title === titleFromFilename(megaFilename) || title === rawStem || title === megaFilename;
  if (!filenameDerived) return cleaned;
  const creatorWords = cleanDisplayName(creatorName).toLowerCase().split(' ').filter(Boolean);
  const titleWords = cleaned.split(' ').filter(Boolean);
  if (creatorWords.length === 0 || titleWords.length <= creatorWords.length) return cleaned;
  const prefixMatches = creatorWords.every(
    (w, i) => titleWords[i]?.toLowerCase() === w,
  );
  if (!prefixMatches) return cleaned;
  const rest = titleWords.slice(creatorWords.length).join(' ').replace(/^[-–—\s]+/, '').trim();
  return rest.length >= 3 ? rest : cleaned;
}

export { SearchSyntaxError };

export type VideoWithCreator = {
  id: number;
  slug: string;
  title: string;
  megaUrl: string | null;
  megaFilename: string;
  thumbnail: string | null;
  thumbnailAvailable: boolean;
  fileSize: bigint | null;
  mimeType: string | null;
  duration: number | null;
  embedUrl: string | null;
  isPrivate: boolean;
  account: { id: number; label: string; status: string; userId: string } | null;
  creator: { slug: string; name: string } | null;
};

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
  // Phase 3: carried on the serialized row so callers that already hold the
  // video (home feed's related pool, up-next selection) can pass
  // getSameCreatorVideos' knownCreatorId instead of re-querying the video
  // just to learn its creator. Additive field; consumers that don't use it
  // are unaffected.
  creatorId: true,
  creator: { select: { id: true, slug: true, name: true } },
  megaAccount: { select: { id: true, userId: true, label: true, status: true } },
} as const;

/** Public-scope predicate: only the shared catalog, never private videos. */
const PUBLIC_SCOPE = { megaAccountId: null, ownerUserId: null } as const;

/**
 * Visibility scope shared by search and the #random command: every video
 * linked through the given user's own MEGA accounts (not disconnected
 * ones) plus the public catalog. Never another user's videos.
 */
function libraryScope(userId?: string) {
  return userId
    ? {
        OR: [
          { megaAccount: { userId, status: { not: MEGA_ACCOUNT_STATUSES.DISCONNECTED } } },
          { ownerUserId: userId },
          PUBLIC_SCOPE,
        ],
      }
    : PUBLIC_SCOPE;
}

/** Exact secret command that switches the search page into random mode. */
export const RANDOM_SEARCH_COMMAND = '#random';

/** True only for the exact command (after trimming) - never substrings. */
export function isRandomSearchCommand(query: string): boolean {
  return query.trim() === RANDOM_SEARCH_COMMAND;
}

/** FNV-1a 32-bit hash for seeding the shuffle. */
function hashSeed(seed: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Deterministic PRNG (mulberry32) so one seed always yields one ordering. */
function seededRandom(seed: string): () => number {
  let a = hashSeed(seed);
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Deterministic Fisher-Yates shuffle: the same seed always produces the
 * same permutation (stable pagination), a new seed a fresh ordering. The
 * database ordering is never touched.
 */
export function shuffleWithSeed<T>(items: readonly T[], seed: string): T[] {
  const arr = [...items];
  const rand = seededRandom(seed);
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/**
 * The #random command: all videos visible to the user, in a deterministic
 * per-seed ordering.
 *
 * Pagination is applied AFTER ordering, so page 1..N partition one stable
 * pseudo-random ordering (no duplicates, no gaps) for a given seed.
 *
 * Implementation (Phase 1 perf): the ordering is computed DATABASE-side as
 * `ORDER BY MD5(seed || id)` - a deterministic hash of the seed and the
 * primary key, so the same seed always yields the same page partition.
 * Only the requested page of IDs crosses the connection (plus a COUNT in
 * the same round trip); the previous implementation transferred EVERY
 * eligible Video.id to Node and Fisher-Yates shuffled them in memory, which
 * is prohibitive over remote round trips. A per-page `ORDER BY RANDOM()` was
 * rejected instead: it reshuffles every page (duplicates/gaps) and is not
 * stable. The MD5 hash has no such problem, and a full-table ORDER BY over
 * a hash is server-side work with no row transfer, unlike the old
 * fetch-all-ids pattern.
 */
export async function listRandomVideos(
  userId?: string,
  page = 1,
  seed = '',
): Promise<PageResult<ReturnType<typeof serializeVideo>>> {
  const perPage = videosPerPage();
  const safePage = Math.max(1, page);
  const take = perPage;
  const skip = (safePage - 1) * perPage;

  // Same visibility rule as libraryScope(): the user's own non-disconnected
  // accounts plus the public catalog. Truthiness mirrors libraryScope -
  // an empty userId sees exactly the public catalog.
  const scope = userId
    ? Prisma.sql`((v."megaAccountId" IS NULL AND v."ownerUserId" IS NULL) OR v."ownerUserId" = ${userId} OR v."megaAccountId" IN (SELECT "id" FROM "MegaAccount" WHERE "userId" = ${userId} AND "status" <> ${MEGA_ACCOUNT_STATUSES.DISCONNECTED}))`
    : Prisma.sql`v."megaAccountId" IS NULL AND v."ownerUserId" IS NULL`;

  // COUNT and the ID page resolve in a single query via COUNT(*) OVER():
  // one round trip for both the total and the page's IDs.
  const idRows = await prisma.$queryRaw<Array<{ id: number; total: bigint }>>`
    SELECT v."id" AS id, COUNT(*) OVER() AS total FROM "Video" AS v
    WHERE ${scope} AND ${playbackOrPublicSql('v')}
    ORDER BY MD5(${seed} || v."id"::text)
    LIMIT ${take} OFFSET ${skip}`;

  if (idRows.length === 0) {
    // Empty page: either an empty library or an out-of-range page. The
    // window total is unavailable with zero rows, so count separately -
    // this path is rare (manual page URLs), the hot path stays at 2 queries.
    const countRows = await prisma.$queryRaw<Array<{ total: bigint }>>`
      SELECT COUNT(*) AS total FROM "Video" AS v
      WHERE ${scope} AND ${playbackOrPublicSql('v')}`;
    const total = Number(countRows[0]?.total ?? 0);
    return {
      items: [],
      total,
      page: safePage,
      perPage,
      totalPages: Math.max(1, Math.ceil(total / perPage)),
    };
  }
  const total = Number(idRows[0].total);

  // LIMIT/OFFSET over a deterministic order keeps pages full under
  // concurrent deletes (rows shift in), so no refill pass is needed.
  const pageIds = idRows.map((r) => r.id);
  const rows = await prisma.video.findMany({
    where: { id: { in: pageIds } },
    select: videoSelect,
  });
  const byId = new Map(rows.map((r) => [r.id, r]));
  const items: NonNullable<ReturnType<typeof serializeVideo>>[] = [];
  for (const id of pageIds) {
    const row = byId.get(id);
    if (row) items.push(serializeVideo(row));
  }

  return {
    items,
    total,
    page: safePage,
    perPage,
    totalPages: Math.max(1, Math.ceil(total / perPage)),
  };
}

export interface PageResult<T> {
  items: T[];
  total: number;
  page: number;
  perPage: number;
  totalPages: number;
}

export type CreatorRef = { id: number; slug: string; name: string };

export function serializeVideo(v: {
  id: number;
  slug: string;
  title: string;
  megaUrl: string | null;
  megaFilename: string;
  thumbnail: string | null;
  thumbnailAvailable: boolean;
  fileSize: bigint | null;
  mimeType: string | null;
  duration: number | null;
  embedUrl: string | null;
  creatorId: number | null;
  creator: CreatorRef | null;
  megaAccount: { id: number; userId: string; label: string; status: string } | null;
  ownerUserId?: string | null;
}) {
  return {
    ...v,
    // VINOVO provider thumbnails are served via /api/vinovo/thumb/<id> so
    // browsers get long-lived private cache headers (the CDN itself sends
    // none). The stored thumbnail URL in the DB is unchanged.
    thumbnail:
      v.thumbnail && isAllowedVinovoImageUrl(v.thumbnail)
        ? `/api/vinovo/thumb/${v.id}`
        : v.thumbnail,
    title: cleanDisplayTitle(v.title, v.megaFilename, v.creator?.name ?? null),
    creator: v.creator ? { ...v.creator, name: cleanDisplayName(v.creator.name) } : v.creator,
    fileSize: v.fileSize === null ? null : Number(v.fileSize),
    isPrivate: v.megaAccount !== null || Boolean(v.ownerUserId),
    account: v.megaAccount
      ? {
          id: v.megaAccount.id,
          label: v.megaAccount.label,
          status: v.megaAccount.status,
          userId: v.megaAccount.userId,
        }
      : null,
  };
}

/** Homepage: deterministic random ordering (sortOrder set at import). */
export async function listVideos(
  page = 1,
): Promise<PageResult<ReturnType<typeof serializeVideo>>> {
  const perPage = videosPerPage();
  const safePage = Math.max(1, page);

  const [items, total] = await Promise.all([
    prisma.video.findMany({
      where: PUBLIC_SCOPE,
      select: videoSelect,
      orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      skip: (safePage - 1) * perPage,
      take: perPage,
    }),
    prisma.video.count({ where: PUBLIC_SCOPE }),
  ]);

  return {
    items: items.map(serializeVideo),
    total,
    page: safePage,
    perPage,
    totalPages: Math.max(1, Math.ceil(total / perPage)),
  };
}

/**
 * Fetch any video by slug (public or private) for the video page, which then
 * enforces ownership for private ones. Includes the owning account so the
 * player can be selected and access checked.
 */
export async function getVideoBySlug(slug: string) {
  const video = await prisma.video.findUnique({
    where: { slug },
    select: {
      ...videoSelect,
      createdAt: true,
      vinovoMapping: {
        select: { status: true, vinovoFilecode: true, embedUrl: true, downloadUrl: true },
      },
    },
  });
  return video
    ? { ...serializeVideo(video), createdAt: video.createdAt, vinovoMapping: video.vinovoMapping ?? null }
    : null;
}

/**
 * Database-side boolean search over the VideoSearch trigram-maintained
 * table.
 *
 * The AST filter decides WHICH videos are eligible (each TERM is one
 * index-backed EXISTS(ILIKE) probe - or an inline ILIKE for sub-3-character
 * terms the trigram index cannot serve - composed with SQL AND/OR/NOT).
 * Weighted ts_rank + trigram similarity over the positive terms decides the
 * ORDER. Ownership uses the exact same rule as the fallback path (own
 * non-disconnected accounts plus the public catalog); the user id never
 * enters the search expression itself.
 *
 * Returns null when the search index is unavailable (fresh pre-migration
 * database), so the caller can use the Prisma/ILIKE fallback.
 * SearchSyntaxError is never swallowed here - malformed queries propagate
 * to the caller.
 */
async function searchVideosFts(
  ast: SearchNode,
  page: number,
  userId?: string,
): Promise<PageResult<ReturnType<typeof serializeVideo>> | null> {
  const filter = buildSearchFilterSql(ast);
  const rank = buildSearchRankSql(ast);

  const perPage = videosPerPage();
  const safePage = Math.max(1, page);
  const take = perPage;
  const skip = (safePage - 1) * perPage;

  const scope =
    userId === undefined
      ? Prisma.sql`v."megaAccountId" IS NULL AND v."ownerUserId" IS NULL`
      : Prisma.sql`((v."megaAccountId" IS NULL AND v."ownerUserId" IS NULL) OR v."ownerUserId" = ${userId} OR v."megaAccountId" IN (SELECT "id" FROM "MegaAccount" WHERE "userId" = ${userId} AND "status" <> ${MEGA_ACCOUNT_STATUSES.DISCONNECTED}))`;

  // The rank is more negative for better matches; rows with no positive-term
  // match (pure-NOT results) get NULL and sort after ranked rows. PostgreSQL
  // sorts NULLs LAST on ASC by default, which is exactly the intent here:
  // ranked rows first, unranked (pure-NOT) rows after, then recency.
  const orderBy =
    rank === null
      ? Prisma.sql`v."createdAt" DESC, v."id" DESC`
      : Prisma.sql`"rank" ASC, v."createdAt" DESC, v."id" DESC`;
  const rankSelect = rank ?? Prisma.sql`NULL`;

  try {
    // Phase 3: COUNT(*) OVER() resolves the total in the same round trip as
    // the page's ids (one query instead of two). Same semantics as the
    // LIMIT/OFFSET page: the window total counts all matching rows.
    const idRows = await prisma.$queryRaw<Array<{ id: number; rank: number | null; total: bigint }>>`
        SELECT v."id" AS id, ${rankSelect} AS rank, COUNT(*) OVER() AS total FROM "Video" AS v
        WHERE ${scope} AND ${playbackOrPublicSql('v')} AND ${filter}
        ORDER BY ${orderBy}
        LIMIT ${take} OFFSET ${skip}`;

    const total = Number(idRows[0]?.total ?? 0);
    if (idRows.length === 0) {
      // Zero rows: the window total is unavailable, so count separately —
      // rare (empty result pages), the hot path stays at 2 queries.
      const countRows = await prisma.$queryRaw<Array<{ total: bigint }>>`
        SELECT COUNT(*) AS total FROM "Video" AS v
        WHERE ${scope} AND ${playbackOrPublicSql('v')} AND ${filter}`;
      const separateTotal = Number(countRows[0]?.total ?? 0);
      return { items: [], total: separateTotal, page: safePage, perPage, totalPages: Math.max(1, Math.ceil(separateTotal / perPage)) };
    }

    const rows = await prisma.video.findMany({
      where: { id: { in: idRows.map((r) => r.id) } },
      select: videoSelect,
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const items = idRows
      .map((r) => byId.get(r.id))
      .filter((r): r is NonNullable<typeof r> => r !== undefined)
      .map(serializeVideo);

    return {
      items,
      total,
      page: safePage,
      perPage,
      totalPages: Math.max(1, Math.ceil(total / perPage)),
    };
  } catch {
    // Search table missing (pre-migration database) or malformed query:
    // caller falls back to the Prisma path rather than failing the search.
    return null;
  }
}

/**
 * Execute an already-parsed search AST: FTS fast path first, Prisma/LIKE
 * fallback when the index is unavailable.
 */
async function executeSearchAst(
  ast: SearchNode,
  page: number,
  userId?: string,
): Promise<PageResult<ReturnType<typeof serializeVideo>>> {
  const perPage = videosPerPage();
  const safePage = Math.max(1, page);

  // Native-index fast path; LIKE fallback when unavailable.
  const fast = await searchVideosFts(ast, safePage, userId);
  if (fast) return fast;

  const scope = libraryScope(userId);

  // AND of [visibility scope, text match]. Deliberately composed via AND so
  // the scope's own OR cannot be clobbered by the match OR (a flat spread
  // would silently drop user isolation!).
  const where = {
    AND: [scope, playbackOrPublicVideoFilter(), buildSearchPrismaWhere(ast)],
  };

  const [items, total] = await Promise.all([
    prisma.video.findMany({
      where,
      select: videoSelect,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (safePage - 1) * perPage,
      take: perPage,
    }),
    prisma.video.count({ where }),
  ]);

  return {
    items: items.map(serializeVideo),
    total,
    page: safePage,
    perPage,
    totalPages: Math.max(1, Math.ceil(total / perPage)),
  };
}

/**
 * Search the catalog visible to ONE website user.
 *
 * Scope: every video linked through the user's own MEGA accounts (all linked
 * accounts, not disconnected ones - same rule as the library) plus the
 * public catalog. Never another user's videos, and never filtered by MEGA
 * folders, paths, node ids or account labels.
 *
 * Matches against: video title, creator name, and the real MEGA filename
 * (which is the "Creator - Title" source of truth from Phase 4).
 *
 * Query language (lib/search.ts): whitespace is implicit OR, `||` explicit
 * OR, `&&` AND, `!` NOT, `(...)` grouping, `"..."` phrase terms. Results
 * are ranked by weighted full-text + trigram relevance over the positive
 * terms (title weighted first); NOT-only queries fall back to recency
 * order. Throws SearchSyntaxError for malformed boolean syntax.
 */
export async function searchVideos(
  query: string,
  page = 1,
  userId?: string,
): Promise<PageResult<ReturnType<typeof serializeVideo>>> {
  const perPage = videosPerPage();
  const q = query.trim();

  if (!q) {
    return { items: [], total: 0, page: 1, perPage, totalPages: 1 };
  }

  return executeSearchAst(parseSearchQuery(q), page, userId);
}

/**
 * Literal (non-boolean) search for internal callers that feed derived text
 * such as video titles into the engine. The whole query is ONE phrase term,
 * so titles containing `&&`, `||`, `!` or parentheses can never become
 * syntax errors or change meaning.
 */
export async function searchVideosLiteral(
  query: string,
  page = 1,
  userId?: string,
): Promise<PageResult<ReturnType<typeof serializeVideo>>> {
  const perPage = videosPerPage();
  const ast = literalSearchNode(query.trim());

  if (!ast) {
    return { items: [], total: 0, page: 1, perPage, totalPages: 1 };
  }

  return executeSearchAst(ast, page, userId);
}

/** Videos by a creator for a specific user (private videos only). */
export async function listVideosByCreator(
  userId: string,
  creatorSlug: string,
  page = 1,
): Promise<{ creator: { id: number; slug: string; name: string; avatar: string | null; description: string | null } | null; result: PageResult<ReturnType<typeof serializeVideo>> }> {
  const perPage = videosPerPage();
  const safePage = Math.max(1, page);

  // P1.6: seek the (userId, slug) composite unique index directly instead
  // of scanning by slug alone and checking ownership in application code.
  // Ownership is now enforced inside the query; the not-found shape is
  // unchanged (creator:null + empty page, never another user's creator).
  const creator = await prisma.creator.findUnique({
    where: { userId_slug: { userId, slug: creatorSlug } },
    select: { id: true, slug: true, name: true, avatar: true, description: true },
  });

  if (!creator) {
    return {
      creator: null,
      result: { items: [], total: 0, page: 1, perPage, totalPages: 1 },
    };
  }

  const where = {
    creatorId: creator.id,
    megaAccount: {
      userId,
      status: { not: MEGA_ACCOUNT_STATUSES.DISCONNECTED },
    },
    ...playbackReadyVideoFilter(),
  };

  const [items, total] = await Promise.all([
    prisma.video.findMany({
      where,
      select: videoSelect,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (safePage - 1) * perPage,
      take: perPage,
    }),
    prisma.video.count({ where }),
  ]);

  return {
    creator: { id: creator.id, slug: creator.slug, name: creator.name, avatar: creator.avatar, description: creator.description },
    result: {
      items: items.map(serializeVideo),
      total,
      page: safePage,
      perPage,
      totalPages: Math.max(1, Math.ceil(total / perPage)),
    },
  };
}

/** All creators with video counts for the authenticated user. */
export async function listCreators(userId: string) {
  const creators = await prisma.creator.findMany({
    where: { userId },
    select: {
      id: true,
      slug: true,
      name: true,
      avatar: true,
      description: true,
      _count: { select: { videos: true } },
    },
    orderBy: { name: 'asc' },
  });
  return creators;
}

/** Basic recommendations: same creator first, then random others (public only). */
export async function getRecommendations(
  currentVideoId: number,
  creatorId: number | null,
  limit = 12,
): Promise<ReturnType<typeof serializeVideo>[]> {
  const exclude = { id: { not: currentVideoId } };

  const sameCreator = creatorId
    ? await prisma.video.findMany({
        where: { ...PUBLIC_SCOPE, ...exclude, creatorId },
        select: videoSelect,
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
        take: limit,
      })
    : [];

  const usedIds = [currentVideoId, ...sameCreator.map((v) => v.id)];
  const remaining = limit - sameCreator.length;
  const others = remaining > 0
    ? await prisma.video.findMany({
        where: { ...PUBLIC_SCOPE, id: { notIn: usedIds } },
        select: videoSelect,
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
        take: remaining,
      })
    : [];

  return [...sameCreator, ...others].map(serializeVideo);
}

// ---------------------------------------------------------------------------
// Private library (per website user, across all their MEGA accounts)
// ---------------------------------------------------------------------------

/**
 * A user's combined private library: videos from every linked MEGA account
 * that is not disconnected. Optionally filtered to one account.
 */
export async function listLibraryVideosForUser(
  userId: string,
  page = 1,
  accountId?: number,
): Promise<PageResult<ReturnType<typeof serializeVideo>>> {
  const perPage = videosPerPage();
  const safePage = Math.max(1, page);

  const where = {
    OR: [
      {
        megaAccount: {
          userId,
          status: { not: MEGA_ACCOUNT_STATUSES.DISCONNECTED },
          ...(accountId ? { id: accountId } : {}),
        },
      },
      // VINOVO-only imports (no MEGA account) owned by this user.
      ...(accountId ? [] : [{ ownerUserId: userId }]),
    ],
    // Playback-ready only (see listNewVideosForUser): MEGA originals
    // without a verified VINOVO copy are source/backup, not discovery.
    ...playbackReadyVideoFilter(),
  };

  const [items, total] = await Promise.all([
    prisma.video.findMany({
      where,
      select: videoSelect,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (safePage - 1) * perPage,
      take: perPage,
    }),
    prisma.video.count({ where }),
  ]);

  return {
    items: items.map(serializeVideo),
    total,
    page: safePage,
    perPage,
    totalPages: Math.max(1, Math.ceil(total / perPage)),
  };
}

/** Total visible private video count for a user (header / summary). */
export async function countLibraryVideosForUser(userId: string): Promise<number> {
  return prisma.video.count({
    where: {
      OR: [
        {
          megaAccount: {
            userId,
            status: { not: MEGA_ACCOUNT_STATUSES.DISCONNECTED },
          },
        },
        { ownerUserId: userId },
      ],
    },
  });
}
