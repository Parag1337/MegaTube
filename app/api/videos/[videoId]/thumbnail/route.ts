import fs from 'node:fs/promises';
import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { prisma } from '@/lib/db';
import { applyCustomThumbnail, resetCustomThumbnail } from '@/lib/thumbs/custom';
import { thumbCandidateFramePath, validThumbCandidateManifest } from '@/lib/thumbs/candidates';

/**
 * POST /api/videos/[videoId]/thumbnail
 *
 * { action: 'frame', frameId } — promote a generated candidate frame to
 * the active custom thumbnail. { action: 'reset' } — clear the override
 * so the automatic/source thumbnail serves again. Owner-only; the
 * response carries the new (versioned) thumbnail URL.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ videoId: string }> },
) {
  try {
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
    const videoId = Number((await params).videoId);
    if (!Number.isInteger(videoId) || videoId <= 0) {
      return NextResponse.json({ error: 'Invalid video ID.' }, { status: 400 });
    }
    const body = (await request.json().catch(() => null)) as {
      action?: unknown;
      frameId?: unknown;
    } | null;
    const action = body?.action;

    if (action === 'reset') {
      const result = await resetCustomThumbnail(videoId, user.id);
      if ('error' in result) return NextResponse.json({ error: result.error }, { status: result.status });
      return NextResponse.json({ thumbnail: result.thumbnail }, { headers: { 'Cache-Control': 'no-store' } });
    }

    if (action !== 'frame' || typeof body?.frameId !== 'string' || !/^s\d+$/.test(body.frameId)) {
      return NextResponse.json({ error: 'Invalid thumbnail action.' }, { status: 400 });
    }
    const video = await prisma.video.findFirst({
      where: { id: videoId, megaAccountId: { not: null } },
      select: {
        megaNodeId: true,
        fileSize: true,
        megaAccount: { select: { userId: true } },
      },
    });
    if (!video?.megaAccount || video.megaAccount.userId !== user.id || !video.megaNodeId) {
      return NextResponse.json({ error: 'Video not found.' }, { status: 404 });
    }
    const sourceSize = video.fileSize !== null ? Number(video.fileSize) : 0;
    const manifest = await validThumbCandidateManifest(videoId, video.megaNodeId, sourceSize);
    const frame = manifest?.frames.find((f) => f.id === body.frameId);
    if (!frame) {
      return NextResponse.json({ error: 'Candidate frame is no longer available.' }, { status: 404 });
    }
    const data = await fs.readFile(thumbCandidateFramePath(videoId, frame.file)).catch(() => null);
    if (!data) return NextResponse.json({ error: 'Candidate frame is no longer available.' }, { status: 404 });
    const result = await applyCustomThumbnail(videoId, user.id, 'jpg', data);
    if ('error' in result) return NextResponse.json({ error: result.error }, { status: result.status });
    return NextResponse.json({ thumbnail: result.thumbnail }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Something went wrong.' }, { status: 500 });
  }
}
