import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { listAccountsWithSessionsForUser } from '@/lib/megaAccounts';
import { enqueueSync } from '@/lib/sync/queue';
import {
  getVinovoDashboard,
  importVinovoFilesForUser,
  retryFailedUploads,
  scanMappingsForUser,
  setMigrationPaused,
  synchronizeNow,
  verifyCompletedMappings,
} from '@/lib/vinovo/service';

/**
 * VINOVO migration actions:
 *   scan   - enqueue a MEGA sync for each linked account (discovery) and
 *            reconcile the DB inventory into VINOVO mappings;
 *   start  - unpause migration (queues everything not yet mirrored);
 *   pause  - pause claiming new uploads (in-flight attempts finish);
 *   resume - unpause again;
 *   retry  - reset the attempt budget for failed/retryable mappings.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ACTIONS = new Set(['scan', 'start', 'pause', 'resume', 'retry', 'verify', 'synchronize', 'import']);

// The route handler can run longer for verification/sync requests.
export const maxDuration = 60;

export async function POST(request: Request) {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
    }
    const body = await request.json().catch(() => null);
    const action = typeof body?.action === 'string' ? body.action : '';
    if (!ACTIONS.has(action)) {
      return NextResponse.json({ error: 'Unknown action.' }, { status: 400 });
    }

    if (action === 'scan') {
      const accounts = await listAccountsWithSessionsForUser(user.id).catch(() => []);
      for (const account of accounts) {
        await enqueueSync(account.id, 'vinovo-scan').catch(() => {});
      }
      await scanMappingsForUser(user.id);
    } else if (action === 'start' || action === 'resume') {
      await setMigrationPaused(user.id, false);
    } else if (action === 'pause') {
      await setMigrationPaused(user.id, true);
    } else if (action === 'retry') {
      await retryFailedUploads(user.id);
    } else if (action === 'verify') {
      await verifyCompletedMappings(user.id, 5000, undefined, { force: true });
    } else if (action === 'synchronize') {
      await synchronizeNow(user.id);
    } else if (action === 'import') {
      // Re-import this user's own VINOVO library (per-user key). This is
      // VINOVO->MegaTube discovery only; no MEGA migration/sync is involved.
      await importVinovoFilesForUser(user.id);
    }

    const snapshot = await getVinovoDashboard(user.id);
    return NextResponse.json(
      { ok: true, snapshot },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch {
    return NextResponse.json({ error: 'Something went wrong.' }, { status: 500 });
  }
}
