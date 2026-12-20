import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { pickRandomPlayableVideo } from '@/lib/videos';

/**
 * "Start Video" on the Shuffle page: one playable random video from the
 * caller's visible library. `excludeIds` (comma-separated, max 50) carries
 * the client's session history so repeats are avoided while alternatives
 * exist. Owner-scoped exactly like the #random listing; never exposes
 * anything beyond id/slug.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
    }
    const raw = new URL(request.url).searchParams.get('excludeIds') ?? '';
    const excludeIds = raw
      .split(',')
      .map((part) => Number(part.trim()))
      .filter((id) => Number.isInteger(id) && id > 0)
      .slice(0, 50);
    const pick = await pickRandomPlayableVideo(user.id, excludeIds);
    if (!pick) {
      return NextResponse.json({ error: 'No playable videos available.' }, { status: 404 });
    }
    return NextResponse.json(
      { id: pick.id, slug: pick.slug },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch {
    return NextResponse.json({ error: 'Something went wrong.' }, { status: 500 });
  }
}
