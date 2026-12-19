import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { prisma } from '@/lib/db';
import { isAllowedVinovoImageUrl } from '@/lib/vinovo/url';

/**
 * GET /api/vinovo/thumb/[videoId]
 *
 * Serves a video's provider-supplied VINOVO thumbnail (the stable
 * `/img/<filecode>.jpg` URL stored on the Video row at import/sync time)
 * through MegaTube with strong private cache headers. The VINOVO CDN
 * sends an ETag but no Cache-Control, so browsers otherwise revalidate on
 * every visit; here the first load populates the browser cache for 7 days
 * (stale-while-revalidate 30 days) and the upstream is only re-fetched on
 * expiry. No VINOVO API call is made per request — the stored URL is used.
 *
 * Access: the video owner (MEGA account owner or VINOVO owner) or anyone
 * for shared public-catalog videos. Another user's private thumbnail is
 * never served.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const CACHE_HEADERS = {
  'Cache-Control': 'private, max-age=604800, stale-while-revalidate=2592000',
} as const;

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ videoId: string }> },
) {
  try {
    const { videoId } = await params;
    const id = Number(videoId);
    if (!Number.isInteger(id) || id <= 0) {
      return NextResponse.json({ error: 'Invalid video ID.' }, { status: 400 });
    }
    const video = await prisma.video.findUnique({
      where: { id },
      select: {
        thumbnail: true,
        megaAccountId: true,
        ownerUserId: true,
        megaAccount: { select: { userId: true } },
      },
    });
    if (!video || !isAllowedVinovoImageUrl(video.thumbnail)) {
      return NextResponse.json({ error: 'Thumbnail not found.' }, { status: 404 });
    }
    const isPublic = video.megaAccountId === null && !video.ownerUserId;
    if (!isPublic) {
      const user = await getCurrentUser();
      const owned =
        user &&
        (video.ownerUserId === user.id || video.megaAccount?.userId === user.id);
      if (!owned) {
        return NextResponse.json({ error: 'Not found.' }, { status: 404 });
      }
    }

    const upstream = await fetch(video.thumbnail, {
      signal: AbortSignal.timeout(15_000),
      headers: { Accept: 'image/*' },
    }).catch(() => null);
    if (!upstream || !upstream.ok) {
      return NextResponse.json({ error: 'Thumbnail unavailable.' }, { status: 404 });
    }
    const bytes = await upstream.arrayBuffer();
    return new NextResponse(bytes, {
      status: 200,
      headers: {
        ...CACHE_HEADERS,
        'Content-Type': upstream.headers.get('content-type') || 'image/jpeg',
        'Content-Length': String(bytes.byteLength),
      },
    });
  } catch {
    return NextResponse.json({ error: 'Something went wrong.' }, { status: 500 });
  }
}
