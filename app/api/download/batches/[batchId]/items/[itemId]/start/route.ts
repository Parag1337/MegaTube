import { NextRequest, NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { startDownloadBatchItem } from '@/lib/download-batches';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function parseId(raw: string): number | null {
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/**
 * POST /api/download/batches/[batchId]/items/[itemId]/start
 *
 * Allocates one job through the existing download registry and returns it;
 * the browser then dispatches that job's hidden iframe. No separate
 * scheduler or concurrency limit is introduced.
 */
export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ batchId: string; itemId: string }> },
) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
  const { batchId: rawBatch, itemId: rawItem } = await params;
  const batchId = parseId(rawBatch);
  const itemId = parseId(rawItem);
  if (batchId === null || itemId === null) {
    return NextResponse.json({ error: 'Invalid batch item.' }, { status: 400 });
  }

  try {
    const result = await startDownloadBatchItem({ userId: user.id, batchId, itemId });
    if (result.kind === 'not-found') {
      return NextResponse.json({ error: 'Download batch item not found.' }, { status: 404 });
    }
    if (result.kind === 'transient') {
      return NextResponse.json(
        { kind: result.kind, item: result.item, error: result.message },
        {
          status: 503,
          headers: {
            'Cache-Control': 'no-store',
            'Retry-After': String(result.retryAfterSeconds),
          },
        },
      );
    }
    if (result.kind === 'busy') {
      return NextResponse.json(
        { kind: result.kind, item: result.item, error: result.message },
        { status: 409, headers: { 'Cache-Control': 'no-store' } },
      );
    }
    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json(
      { error: 'Could not start this batch item.' },
      { status: 500 },
    );
  }
}
