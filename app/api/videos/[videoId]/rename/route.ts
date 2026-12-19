import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { renameVideo, RenameError } from '@/lib/videoRename';
import { withMegaSession, evictMegaSession } from '@/lib/sync/session-cache';
import { renameMegaNode } from '@/lib/mega/nodeOps';
import { markAccountReauthRequired } from '@/lib/megaAccounts';
import { prisma } from '@/lib/db';
import { renameVinovoDisplayTitle, VinovoManageError } from '@/lib/vinovo/service';

/**
 * POST /api/videos/[videoId]/rename { name }
 *
 * Primary path (spec §11): when the video has a verified VINOVO copy,
 * rename ONLY the VINOVO display title using the owner's key, then update
 * MegaTube's title. The original MEGA filename/node are preserved.
 * Fallback: videos without a ready VINOVO copy keep the existing MEGA
 * rename operation (the separate operation that explicitly requires it).
 * All ownership checks are enforced server-side in both paths.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ videoId: string }> },
) {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
    }
    const { videoId } = await params;
    const videoIdNum = Number(videoId);
    if (!Number.isInteger(videoIdNum) || videoIdNum <= 0) {
      return NextResponse.json({ error: 'Invalid video ID.' }, { status: 400 });
    }
    const body = (await request.json().catch(() => null)) as { name?: unknown } | null;

    const owned = await prisma.video.findFirst({
      where: { id: videoIdNum, OR: [{ megaAccount: { userId: user.id } }, { ownerUserId: user.id }] },
      select: { id: true },
    });
    if (owned) {
      const mapping = await prisma.vinovoMapping.findUnique({
        where: { videoId: videoIdNum },
        select: { status: true, vinovoFilecode: true, userId: true },
      });
      if (mapping?.status === 'COMPLETED' && mapping.vinovoFilecode && mapping.userId === user.id) {
        // Dialog sends a filename; VINOVO renames the display title.
        const titleInput =
          typeof body?.name === 'string' ? body.name.trim().replace(/\.[^.]+$/, '') || body.name : body?.name;
        const renamed = await renameVinovoDisplayTitle(videoIdNum, user.id, titleInput);
        return NextResponse.json({
          video: { id: renamed.id, title: renamed.title, megaFilename: renamed.megaFilename },
        });
      }
    }

    const video = await renameVideo(videoIdNum, user.id, body?.name, {
      withMegaSession,
      renameMegaNode,
      markAccountReauthRequired,
      evictMegaSession,
    });
    return NextResponse.json({ video });
  } catch (err) {
    if (err instanceof RenameError) {
      return NextResponse.json(
        { error: err.message, megaRenamed: err.megaRenamed || undefined },
        { status: err.status },
      );
    }
    if (err instanceof VinovoManageError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return NextResponse.json({ error: 'Something went wrong.' }, { status: 500 });
  }
}
