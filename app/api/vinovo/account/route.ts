import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { getVinovoDashboard, refreshVinovoAccount } from '@/lib/vinovo/service';

/**
 * Refresh the VINOVO-reported account snapshot (Test connection /
 * Refresh account information). Server-side only: the API key never
 * leaves the server.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST() {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
    }
    const result = await refreshVinovoAccount(user.id);
    const snapshot = await getVinovoDashboard(user.id);
    return NextResponse.json(
      { ok: result.ok, snapshot },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch {
    return NextResponse.json({ error: 'Something went wrong.' }, { status: 500 });
  }
}
