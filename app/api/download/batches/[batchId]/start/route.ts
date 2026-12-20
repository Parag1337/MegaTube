import { NextRequest, NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { startDownloadBatch } from '@/lib/download-batches';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** POST /api/download/batches/[batchId]/start - queued -> running. */
export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ batchId: string }> },
) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
  }
  const batchId = Number((await params).batchId);
  if (!Number.isInteger(batchId) || batchId <= 0) {
    return NextResponse.json({ error: 'Invalid batch id.' }, { status: 400 });
  }
  try {
    const batch = await startDownloadBatch(user.id, batchId);
    if (!batch) {
      return NextResponse.json({ error: 'Download batch not found.' }, { status: 404 });
    }
    return NextResponse.json({ batch }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json(
      { error: 'Could not start the download batch.' },
      { status: 500 },
    );
  }
}
