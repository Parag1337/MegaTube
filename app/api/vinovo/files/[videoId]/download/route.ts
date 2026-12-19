import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { getVinovoDownloadForUser, VinovoManageError } from '@/lib/vinovo/service';

/**
 * GET /api/vinovo/files/[videoId]/download
 *
 * Returns a fresh VINOVO download URL for a verified mapping. A fresh link is
 * checked against VINOVO on every request, so an expired or removed copy is
 * never handed out and API credentials never leave the server.
 *
 *   ?redirect=1  -> 302 straight to the VINOVO URL (browser downloads directly
 *                   from VINOVO; large files do not pass through MegaTube)
 *   default      -> JSON { url, filename, filecode }
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ videoId: string }> },
) {
  try {
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
    const raw = (await params).videoId;
    const videoId = Number(raw);
    if (!Number.isInteger(videoId) || videoId <= 0) {
      return NextResponse.json({ error: 'Invalid video ID.' }, { status: 400 });
    }
    const result = await getVinovoDownloadForUser(videoId, user.id);
    const url = new URL(request.url);
    if (url.searchParams.get('redirect') === '1') {
      return new NextResponse(null, {
        status: 302,
        headers: {
          Location: result.url,
          'Cache-Control': 'no-store',
          'X-Vinovo-Filename': encodeURIComponent(result.filename),
        },
      });
    }
    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    if (err instanceof VinovoManageError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return NextResponse.json({ error: 'Something went wrong.' }, { status: 500 });
  }
}
