import { NextRequest, NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { removeUndownloaded } from '@/lib/undownloaded';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** DELETE /api/undownloaded/[videoId] - manual removal, always user-scoped. */
export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ videoId: string }> },
) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
  }
  const videoId = Number((await params).videoId);
  if (!Number.isInteger(videoId) || videoId <= 0) {
    return NextResponse.json({ error: 'Invalid video id.' }, { status: 400 });
  }
  try {
    const removed = await removeUndownloaded(user.id, videoId);
    return NextResponse.json(
      { removed },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch {
    return NextResponse.json(
      { error: 'Could not remove this item.' },
      { status: 500 },
    );
  }
}
