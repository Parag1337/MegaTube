import { NextResponse } from 'next/server';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { getCurrentUser } from '@/lib/auth';
import { prisma } from '@/lib/db';
import { thumbCandidateFramePath, validThumbCandidateManifest } from '@/lib/thumbs/candidates';

/**
 * GET /api/videos/[videoId]/thumbnail-candidates/[frameId]
 *
 * Serves one cached candidate frame. Identity is re-validated against
 * the current row on every request: a frame from a superseded source
 * identity is never served (404), matching the thumbnail/preview rules.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ videoId: string; frameId: string }> },
) {
  try {
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
    const { videoId: rawId, frameId } = await params;
    const videoId = Number(rawId);
    if (!Number.isInteger(videoId) || videoId <= 0 || !/^s\d+$/.test(frameId)) {
      return NextResponse.json({ error: 'Invalid video or frame ID.' }, { status: 400 });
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
    const frame = manifest?.frames.find((f) => f.id === frameId);
    if (!frame) return NextResponse.json({ error: 'Frame not found.' }, { status: 404 });
    const stream = createReadStream(thumbCandidateFramePath(videoId, frame.file));
    const webStream = Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>;
    return new NextResponse(webStream, {
      headers: {
        'Content-Type': 'image/jpeg',
        'Cache-Control': 'private, max-age=3600',
      },
    });
  } catch {
    return NextResponse.json({ error: 'Something went wrong.' }, { status: 500 });
  }
}
