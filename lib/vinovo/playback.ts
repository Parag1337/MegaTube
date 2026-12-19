/**
 * Playback visibility helpers shared by server queries and the video page.
 *
 * Discovery surfaces only expose videos with a successful VINOVO playback
 * mapping. MEGA remains the permanent backup/download source; it is never
 * used as a playback fallback when a video is unmigrated or still processing.
 */

import { Prisma } from '../../generated/client';
import type { VinovoMappingStatus } from './types';

export const PLAYBACK_READY_STATUS: VinovoMappingStatus = 'COMPLETED';

export interface PlaybackReadiness {
  ready: boolean;
  status: VinovoMappingStatus;
  embedUrl: string | null;
}

/** Prisma nested relation filter for `video.vinovoMapping`. */
export function playbackReadyMappingFilter() {
  return {
    status: PLAYBACK_READY_STATUS,
    vinovoFilecode: { not: null },
    embedUrl: { not: null },
  } as const;
}

/** Prisma filter fragment for a Video row. */
export function playbackReadyVideoFilter() {
  return {
    vinovoMapping: { is: playbackReadyMappingFilter() },
  } as const;
}

/** Raw-SQL predicate over the `Video` table alias (default `v`). */
export function playbackReadySql(alias = 'v'): Prisma.Sql {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias)) {
    throw new Error('Invalid SQL alias');
  }
  const a = Prisma.raw(`"${alias}"`);
  return Prisma.sql`EXISTS (SELECT 1 FROM "VinovoMapping" AS vm WHERE vm."videoId" = ${a}."id" AND vm."status" = 'COMPLETED' AND vm."vinovoFilecode" IS NOT NULL AND vm."embedUrl" IS NOT NULL)`;
}

/**
 * Playable-or-public predicate: shared-catalog videos (megaAccountId
 * null, legacy embedUrl playback) stay playable without a mapping;
 * private MEGA videos must have a COMPLETED VINOVO mapping. Used by
 * mixed scopes (search, random, recommendations).
 */
export function playbackOrPublicVideoFilter() {
  return {
    OR: [{ megaAccountId: null, ownerUserId: null }, playbackReadyVideoFilter()],
  };
}

export function playbackOrPublicSql(alias = 'v'): Prisma.Sql {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias)) {
    throw new Error('Invalid SQL alias');
  }
  const a = Prisma.raw(`"${alias}"`);
  return Prisma.sql`(${a}."megaAccountId" IS NULL AND ${a}."ownerUserId" IS NULL OR EXISTS (SELECT 1 FROM "VinovoMapping" AS vm WHERE vm."videoId" = ${a}."id" AND vm."status" = 'COMPLETED' AND vm."vinovoFilecode" IS NOT NULL AND vm."embedUrl" IS NOT NULL))`;
}

export function isPlaybackReadyMapping(mapping: {
  status: string;
  vinovoFilecode: string | null;
  embedUrl: string | null;
} | null | undefined): boolean {
  return Boolean(
    mapping &&
      mapping.status === PLAYBACK_READY_STATUS &&
      mapping.vinovoFilecode &&
      mapping.embedUrl,
  );
}

export function playbackReadinessFromMapping(
  mapping: {
    status: string;
    vinovoFilecode: string | null;
    embedUrl: string | null;
  } | null | undefined,
): PlaybackReadiness {
  const status = (mapping?.status ?? 'NOT_UPLOADED') as VinovoMappingStatus;
  const ready = isPlaybackReadyMapping(mapping);
  return {
    ready,
    status,
    embedUrl: ready && mapping?.embedUrl ? mapping.embedUrl : null,
  };
}

/** User-facing not-ready explanation for the video page (never a MEGA fallback). */
export function notReadyMessage(status: VinovoMappingStatus | string): string {
  switch (status) {
    case 'NOT_UPLOADED':
      return 'This video has not been migrated to VINOVO yet. Start or resume migration in Settings to make it playable.';
    case 'QUEUED':
      return 'This video is queued for upload to VINOVO. Playback will be available once the upload and processing finish.';
    case 'UPLOADING':
      return 'This video is currently being uploaded to VINOVO. Playback will be available once processing finishes.';
    case 'PROCESSING':
      return 'VINOVO is still processing this video. Playback will be available automatically once processing completes.';
    case 'NEEDS_RETRY':
      return 'The VINOVO upload did not complete and will be retried automatically. Check Settings for details.';
    case 'FAILED':
      return 'Migration to VINOVO failed. Retry failed uploads from Settings.';
    case 'MISSING':
      return 'The VINOVO copy is missing and will be re-uploaded. Playback returns once the new copy is ready.';
    case 'HIDDEN':
      return 'This video is hidden from your library. Its files remain on MEGA and VINOVO.';
    case 'COMPLETED':
      return 'This video is marked complete but has no playable VINOVO link yet.';
    default:
      return 'This video is not ready for VINOVO playback yet.';
  }
}
