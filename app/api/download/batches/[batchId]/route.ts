import { NextRequest, NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { cancelDownloadBatch, getDownloadBatch } from '@/lib/download-batches';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function parseId(raw: string): number | null {
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function errorResponse(status: number, message: string): NextResponse {
  return NextResponse.json({ error: message }, { status, headers: { 'Cache-Control': 'no-store' } });
}

/** GET /api/download/batches/[batchId] - durable batch + live item states. */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ batchId: string }> },
) {
  const user = await getCurrentUser();
  if (!user) return errorResponse(401, 'Not authenticated.');
  const batchId = parseId((await params).batchId);
  if (batchId === null) return errorResponse(400, 'Invalid batch id.');
  try {
    const batch = await getDownloadBatch(user.id, batchId);
    if (!batch) return errorResponse(404, 'Download batch not found.');
    return NextResponse.json({ batch }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return errorResponse(500, 'Could not load the download batch.');
  }
}

/** DELETE /api/download/batches/[batchId] - cancel this batch only. */
export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ batchId: string }> },
) {
  const user = await getCurrentUser();
  if (!user) return errorResponse(401, 'Not authenticated.');
  const batchId = parseId((await params).batchId);
  if (batchId === null) return errorResponse(400, 'Invalid batch id.');
  try {
    const batch = await cancelDownloadBatch(user.id, batchId);
    if (!batch) return errorResponse(404, 'Download batch not found.');
    return NextResponse.json({ batch }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return errorResponse(500, 'Could not cancel the download batch.');
  }
}
