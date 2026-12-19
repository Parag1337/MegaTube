import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import {
  getVinovoFileDetails,
  renameVinovoDisplayTitle,
  VinovoManageError,
} from '@/lib/vinovo/service';

/**
 * VINOVO file information and display-title management for one owned video.
 *
 *   GET    /api/vinovo/files/[videoId]        live file info + stored mapping
 *   PATCH  /api/vinovo/files/[videoId]        { title } rename VINOVO display title
 *   DELETE /api/vinovo/files/[videoId]        VINOVO mirror delete
 *
 * VINOVO's official API documents no file-delete endpoint. The DELETE route
 * therefore reports that honestly instead of calling an undocumented URL.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function parseVideoId(raw: string): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ videoId: string }> },
) {
  try {
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
    const videoId = parseVideoId((await params).videoId);
    if (!videoId) return NextResponse.json({ error: 'Invalid video ID.' }, { status: 400 });
    const details = await getVinovoFileDetails(videoId, user.id);
    return NextResponse.json({ file: details }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    if (err instanceof VinovoManageError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return NextResponse.json({ error: 'Something went wrong.' }, { status: 500 });
  }
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ videoId: string }> },
) {
  try {
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
    const videoId = parseVideoId((await params).videoId);
    if (!videoId) return NextResponse.json({ error: 'Invalid video ID.' }, { status: 400 });
    const body = (await request.json().catch(() => null)) as { title?: unknown } | null;
    const result = await renameVinovoDisplayTitle(videoId, user.id, body?.title);
    return NextResponse.json({ ok: true, ...result }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    if (err instanceof VinovoManageError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return NextResponse.json({ error: 'Something went wrong.' }, { status: 500 });
  }
}

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ videoId: string }> },
) {
  try {
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
    const videoId = parseVideoId((await params).videoId);
    if (!videoId) return NextResponse.json({ error: 'Invalid video ID.' }, { status: 400 });
    // Ownership is still checked via the file details call.
    await getVinovoFileDetails(videoId, user.id);
    return NextResponse.json(
      {
        error:
          'Deleting a VINOVO file is not supported: the official VINOVO API documents no file-delete endpoint. Nothing was deleted.',
      },
      { status: 501 },
    );
  } catch (err) {
    if (err instanceof VinovoManageError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return NextResponse.json({ error: 'Something went wrong.' }, { status: 500 });
  }
}
