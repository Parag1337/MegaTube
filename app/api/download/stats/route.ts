import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { getDownloadJobStats } from '@/lib/download-jobs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Aggregate download-queue observability. Deliberately contains no user,
 * video, filename or credential material - only bounded-concurrency counts.
 */
export async function GET() {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
  }
  return NextResponse.json(
    { downloads: getDownloadJobStats() },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
