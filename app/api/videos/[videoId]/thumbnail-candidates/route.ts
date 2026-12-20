import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { prisma } from '@/lib/db';
import {
  getOrGenerateThumbCandidates,
  loadThumbCandidateVideo,
  ThumbCandidateError,
} from '@/lib/thumbs/candidates';

/**
 * GET /api/videos/[videoId]/thumbnail-candidates
 *
 * On-demand candidate frames for the Change Thumbnail dialog. Generation
 * (bounded MEGA window acquisition + ffmpeg) happens here, synchronously
 * with the dialog's loading state — never on page load. Owner-only;
 * non-owners and public-catalog videos get the same 404 as a missing id.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ videoId: string }> },
) {
  try {
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
    const videoId = Number((await params).videoId);
    if (!Number.isInteger(videoId) || videoId <= 0) {
      return NextResponse.json({ error: 'Invalid video ID.' }, { status: 400 });
    }
    const owned = await prisma.video.findFirst({
      where: { id: videoId, megaAccountId: { not: null } },
      select: { megaAccount: { select: { userId: true } } },
    });
    if (!owned?.megaAccount || owned.megaAccount.userId !== user.id) {
      return NextResponse.json({ error: 'Video not found.' }, { status: 404 });
    }
    const video = await loadThumbCandidateVideo(videoId);
    if (!video) return NextResponse.json({ error: 'Video not found.' }, { status: 404 });
    const manifest = await getOrGenerateThumbCandidates(video);
    return NextResponse.json(
      {
        frames: manifest.frames.map((f) => ({
          id: f.id,
          startSec: f.startSec,
          url: `/api/videos/${videoId}/thumbnail-candidates/${f.id}`,
        })),
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (err) {
    if (err instanceof ThumbCandidateError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return NextResponse.json({ error: 'Could not prepare thumbnail candidates.' }, { status: 500 });
  }
}
