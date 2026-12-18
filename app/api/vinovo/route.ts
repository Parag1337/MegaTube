import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { getVinovoDashboard } from '@/lib/vinovo/service';

/**
 * VINOVO Settings dashboard snapshot. VINOVO-reported values (account
 * email/balance/storage) are stored snapshots from /account/info and are
 * kept separate from MegaTube-calculated migration counts.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
    }
    const snapshot = await getVinovoDashboard(user.id);
    return NextResponse.json(snapshot, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Something went wrong.' }, { status: 500 });
  }
}
