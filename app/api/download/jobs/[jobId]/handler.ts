import { NextRequest } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { handleDownloadJobRequest } from '@/app/api/download/[videoId]/handler';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** GET /api/download/jobs/[jobId] - truthful status for one tracked job. */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ jobId: string }> },
) {
  const user = await getCurrentUser();
  return handleDownloadJobRequest(user?.id ?? null, (await params).jobId, 'GET');
}

/** DELETE /api/download/jobs/[jobId] - cancel queued/running job. */
export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ jobId: string }> },
) {
  const user = await getCurrentUser();
  return handleDownloadJobRequest(user?.id ?? null, (await params).jobId, 'DELETE');
}
