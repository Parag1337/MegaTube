import fs from 'node:fs';
import path from 'node:path';
import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { prisma } from '@/lib/db';
import {
  applyCustomThumbnail,
  customThumbsDir,
  MAX_CUSTOM_THUMB_BYTES,
  sniffCustomImageType,
} from '@/lib/thumbs/custom';
import { runFfmpeg } from '@/lib/preview/ffmpeg';
import { thumbMeanBrightness } from '@/lib/thumbs/repair';

/**
 * POST /api/videos/[videoId]/thumbnail-upload (multipart: file)
 *
 * Validates the upload by CONTENT (magic bytes), decodes/re-encodes it
 * with ffmpeg (normalizes format, strips metadata, caps dimensions),
 * then stores it through the same custom-thumbnail path as frame picks.
 * The user's filename is never used in any path.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ videoId: string }> },
) {
  let tmpIn: string | null = null;
  let tmpOut: string | null = null;
  try {
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
    const videoId = Number((await params).videoId);
    if (!Number.isInteger(videoId) || videoId <= 0) {
      return NextResponse.json({ error: 'Invalid video ID.' }, { status: 400 });
    }
    const declared = Number(request.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > MAX_CUSTOM_THUMB_BYTES + 1024 * 1024) {
      return NextResponse.json({ error: 'Image is too large (max 5 MB).' }, { status: 413 });
    }
    const owned = await prisma.video.findFirst({
      where: { id: videoId, megaAccountId: { not: null } },
      select: { megaAccount: { select: { userId: true } } },
    });
    if (!owned?.megaAccount || owned.megaAccount.userId !== user.id) {
      return NextResponse.json({ error: 'Video not found.' }, { status: 404 });
    }

    const form = await request.formData().catch(() => null);
    const file = form?.get('file');
    if (!(file instanceof File)) {
      return NextResponse.json({ error: 'No image file was provided.' }, { status: 400 });
    }
    if (file.size === 0) return NextResponse.json({ error: 'Empty image file.' }, { status: 400 });
    if (file.size > MAX_CUSTOM_THUMB_BYTES) {
      return NextResponse.json({ error: 'Image is too large (max 5 MB).' }, { status: 413 });
    }
    const data = Buffer.from(await file.arrayBuffer());
    if (!sniffCustomImageType(data)) {
      return NextResponse.json(
        { error: 'Unsupported image type. Use JPEG, PNG, or WebP.' },
        { status: 415 },
      );
    }

    const dir = customThumbsDir();
    await fs.promises.mkdir(dir, { recursive: true });
    tmpIn = path.join(dir, `.upload-${process.pid}-${Date.now()}.in`);
    tmpOut = path.join(dir, `.upload-${process.pid}-${Date.now()}.jpg`);
    await fs.promises.writeFile(tmpIn, data);
    const run = await runFfmpeg(
      [
        '-i', tmpIn,
        '-frames:v', '1',
        '-vf', "scale='min(1280,iw)':-2",
        '-q:v', '3',
        '-y', tmpOut,
      ],
      30_000,
    );
    if (run.code !== 0) {
      return NextResponse.json({ error: 'The image could not be decoded.' }, { status: 422 });
    }
    // Decodable image check (brightness probe doubles as decode validation;
    // a deliberately dark upload is still accepted on successful decode).
    const mean = await thumbMeanBrightness(tmpOut);
    if (mean === null) {
      return NextResponse.json({ error: 'The image could not be decoded.' }, { status: 422 });
    }
    const normalized = await fs.promises.readFile(tmpOut);
    const result = await applyCustomThumbnail(videoId, user.id, 'jpg', normalized);
    if ('error' in result) return NextResponse.json({ error: result.error }, { status: result.status });
    return NextResponse.json({ thumbnail: result.thumbnail }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Something went wrong.' }, { status: 500 });
  } finally {
    if (tmpIn) await fs.promises.rm(tmpIn, { force: true }).catch(() => {});
    if (tmpOut) await fs.promises.rm(tmpOut, { force: true }).catch(() => {});
  }
}
