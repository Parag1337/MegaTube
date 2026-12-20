import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { canManagePreviews } from '@/lib/preview/admin';
import { getPreviewJobsPage } from '@/lib/preview/jobs';
import { enforcePreviewRateLimit } from '@/lib/preview/rate-limit';

/**
 * Preview Manager paginated job list (pending queue / completed / failed).
 * Owner-scoped like every admin preview route; query params are validated
 * and clamped before they reach the database.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const STATUSES = new Set(['pending', 'queued', 'generating', 'completed', 'failed', 'unsupported']);

export async function GET(request: Request) {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
    }
    if (!canManagePreviews(user)) {
      return NextResponse.json({ error: 'Not authorized.' }, { status: 403 });
    }
    const limited = enforcePreviewRateLimit(user.id, 'admin-jobs');
    if (limited) return limited;

    const url = new URL(request.url);
    const rawStatus = url.searchParams.get('status') ?? '';
    const page = Number(url.searchParams.get('page'));
    const pageSize = Number(url.searchParams.get('pageSize'));
    const result = await getPreviewJobsPage(user.id, {
      status: STATUSES.has(rawStatus) ? rawStatus : undefined,
      q: (url.searchParams.get('q') ?? '').slice(0, 100) || undefined,
      page: Number.isFinite(page) && page > 0 ? page : 1,
      pageSize: Number.isFinite(pageSize) && pageSize > 0 ? pageSize : 10,
    });

    return NextResponse.json({ result }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Something went wrong.' }, { status: 500 });
  }
}
