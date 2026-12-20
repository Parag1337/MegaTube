import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { getRandomThumbnailJobStatus, startRandomThumbnailJob } from '@/lib/thumbs/random-assign';

/**
 * Assign Random quick path.
 *
 * POST — accept a durable background job (202-style: returns as soon as
 * the job is persisted; generation continues server-side after the
 * dialog closes). Repeated calls while a job is active return that job.
 * GET  — poll status for the watcher's completion/error notification.
 * Owner-scoped; non-owners see the same 404 as a missing video.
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
    const result = await startRandomThumbnailJob(videoId, user.id);
    if ('error' in result) return NextResponse.json({ error: result.error }, { status: result.status });
    return NextResponse.json(
      { jobId: result.jobId, status: result.status },
      { status: 202, headers: { 'Cache-Control': 'no-store' } },
    );
  } catch {
    return NextResponse.json({ error: 'Something went wrong.' }, { status: 500 });
  }
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ videoId: string }> },
) {
  try {
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
    const videoId = Number((await params).videoId);
    if (!Number.isInteger(videoId) || videoId <= 0) {
      return NextResponse.json({ error: 'Invalid video ID.' }, { status: 400 });
    }
    const rawJobId = Number(new URL(request.url).searchParams.get('jobId'));
    const status = await getRandomThumbnailJobStatus(
      videoId,
      user.id,
      Number.isInteger(rawJobId) && rawJobId > 0 ? rawJobId : undefined,
    );
    if (!status) {
      return NextResponse.json({ status: 'none' }, { headers: { 'Cache-Control': 'no-store' } });
    }
    return NextResponse.json(status, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Something went wrong.' }, { status: 500 });
  }
}
