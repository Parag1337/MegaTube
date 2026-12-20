import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { listUndownloaded } from '@/lib/undownloaded';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** GET /api/undownloaded - expired rows are swept opportunistically. */
export async function GET() {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
  }
  try {
    const result = await listUndownloaded(user.id);
    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json(
      { error: 'Could not load the undownloaded list.' },
      { status: 500 },
    );
  }
}
