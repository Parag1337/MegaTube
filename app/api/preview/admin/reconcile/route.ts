import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { canManagePreviews } from '@/lib/preview/admin';
import { reconcilePreviewJobsForUser } from '@/lib/preview/jobs';
import { enforcePreviewRateLimit } from '@/lib/preview/rate-limit';

/**
 * Preview Manager "Reconcile": recheck DB + filesystem for the caller's
 * library and enqueue jobs for missing/invalid/outdated previews.
 * Enqueue-only (the durable worker generates asynchronously), owner-only.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST() {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
    }
    if (!canManagePreviews(user)) {
      return NextResponse.json({ error: 'Not authorized.' }, { status: 403 });
    }
    const limited = enforcePreviewRateLimit(user.id, 'admin-reconcile');
    if (limited) return limited;

    const result = await reconcilePreviewJobsForUser(user.id);

    return NextResponse.json(
      { result },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch {
    return NextResponse.json({ error: 'Something went wrong.' }, { status: 500 });
  }
}
