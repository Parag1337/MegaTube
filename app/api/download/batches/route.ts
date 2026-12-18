import { NextRequest, NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import {
  createDownloadBatch,
  DownloadBatchError,
  listDownloadBatches,
} from '@/lib/download-batches';
import type { DownloadBatchSource } from '@/lib/download-batches';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function errorResponse(status: number, message: string): NextResponse {
  return NextResponse.json({ error: message }, { status, headers: { 'Cache-Control': 'no-store' } });
}

/** GET /api/download/batches?active=1 - durable batch summaries for resume. */
export async function GET(request: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return errorResponse(401, 'Not authenticated.');
  try {
    const activeOnly = request.nextUrl.searchParams.get('active') === '1';
    const batches = await listDownloadBatches(user.id, activeOnly);
    return NextResponse.json({ batches }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return errorResponse(500, 'Could not load download batches.');
  }
}

/**
 * POST /api/download/batches
 * Body: { source: 'watchlist' | 'undownloaded' | 'videos', videoIds?: number[] }
 *
 * Creates the durable batch for every selected video. Duplicate requests for
 * the same active set return the existing batch (200) instead of scheduling
 * a second copy.
 */
export async function POST(request: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return errorResponse(401, 'Not authenticated.');
  const body = (await request.json().catch(() => null)) as
    | { source?: unknown; videoIds?: unknown }
    | null;
  const source = body?.source;
  if (source !== 'watchlist' && source !== 'undownloaded' && source !== 'videos') {
    return errorResponse(400, 'Invalid batch source.');
  }
  try {
    const { batch, created } = await createDownloadBatch(
      user.id,
      source as DownloadBatchSource,
      body?.videoIds,
    );
    return NextResponse.json(
      { batch, created },
      { status: created ? 201 : 200, headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (err) {
    if (err instanceof DownloadBatchError) return errorResponse(err.status, err.message);
    return errorResponse(500, 'Could not create the download batch.');
  }
}
