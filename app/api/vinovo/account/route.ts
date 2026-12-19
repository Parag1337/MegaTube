import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import {
  connectVinovoAccount,
  disconnectVinovoAccount,
  getVinovoDashboard,
  refreshVinovoAccount,
  VinovoManageError,
} from '@/lib/vinovo/service';

/**
 * Per-user VINOVO connection management.
 *
 * POST   { apiKey }  Connect/replace: the key is tested against VINOVO
 *                    first, then encrypted + saved, then the library is
 *                    imported. The raw key is never returned.
 * POST   (no body)   Test/refresh the saved connection + account snapshot.
 * DELETE             Disconnect: erase the stored key. Records preserved.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

export async function POST(request: Request) {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
    }
    const body = (await request.json().catch(() => null)) as { apiKey?: unknown } | null;
    if (body && typeof body.apiKey === 'string' && body.apiKey.trim()) {
      const result = await connectVinovoAccount(user.id, body.apiKey);
      const snapshot = await getVinovoDashboard(user.id);
      return NextResponse.json(
        { ok: true, apiKeyHint: result.apiKeyHint, account: result.account, import: result.import, snapshot },
        { headers: NO_STORE },
      );
    }
    const result = await refreshVinovoAccount(user.id);
    const snapshot = await getVinovoDashboard(user.id);
    return NextResponse.json({ ok: result.ok, snapshot }, { headers: NO_STORE });
  } catch (err) {
    if (err instanceof VinovoManageError) {
      return NextResponse.json({ error: err.message }, { status: err.status, headers: NO_STORE });
    }
    // VinovoError from credential validation (bad key shape / server config)
    const name = err && typeof err === 'object' ? (err as { name?: string }).name : undefined;
    if (name === 'VinovoError') {
      const code = (err as { code?: string }).code;
      const status = code === 'auth' ? 401 : code === 'rate_limited' ? 429 : code === 'not_configured' ? 500 : 502;
      const message = err instanceof Error ? err.message : 'VINOVO connection failed.';
      return NextResponse.json({ error: message }, { status, headers: NO_STORE });
    }
    return NextResponse.json({ error: 'Something went wrong.' }, { status: 500 });
  }
}

export async function DELETE() {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
    }
    await disconnectVinovoAccount(user.id);
    const snapshot = await getVinovoDashboard(user.id);
    return NextResponse.json({ ok: true, snapshot }, { headers: NO_STORE });
  } catch {
    return NextResponse.json({ error: 'Something went wrong.' }, { status: 500 });
  }
}
