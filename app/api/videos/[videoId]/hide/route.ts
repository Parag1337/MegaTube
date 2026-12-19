import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { hideVideoFromLibrary, VinovoManageError } from '@/lib/vinovo/service';

/**
 * POST /api/videos/[videoId]/hide
 *
 * Removes a video from the visible MegaTube library only. Neither the MEGA
 * original nor the VINOVO copy is deleted or modified.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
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
    const result = await hideVideoFromLibrary(videoId, user.id);
    return NextResponse.json({ ok: true, ...result }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    if (err instanceof VinovoManageError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return NextResponse.json({ error: 'Something went wrong.' }, { status: 500 });
  }
}
