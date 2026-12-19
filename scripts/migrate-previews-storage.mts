/**
 * Migrate preview artifacts from the current PREVIEW_CACHE_DIR to the
 * persistent default location (data/previews, or $PREVIEW_STORAGE_TARGET).
 *
 * Safe + resumable:
 *  - copies every *.preview.mp4 / *.json / *.sprite.jpg file;
 *  - validates each copied .mp4 with the same ffprobe/faststart validator
 *    the generation pipeline uses (validateMontageFile);
 *  - skips files already present AND valid at the destination (re-runs are
 *    no-ops for migrated files);
 *  - never deletes source files (cleanup only after a verified re-run:
 *    pass --prune-source);
 *  - DB job rows/sidecars are untouched: sidecar JSON is copied verbatim,
 *    so validity checks pass unchanged at the new location.
 *
 * Usage:
 *   npx tsx scripts/migrate-previews-storage.mts [--from DIR] [--to DIR] [--prune-source]
 *
 * Defaults: from = $PREVIEW_CACHE_DIR or /tmp/opencode/megatube-previews,
 *           to   = $PREVIEW_STORAGE_TARGET or ./data/previews.
 */
import fs from 'node:fs';
import path from 'node:path';
import 'dotenv/config';

function argValue(name: string): string | null {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : null;
}

async function main() {
  const fromDir = path.resolve(
    argValue('--from') ?? process.env.PREVIEW_CACHE_DIR ?? '/tmp/opencode/megatube-previews',
  );
  const toDir = path.resolve(argValue('--to') ?? process.env.PREVIEW_STORAGE_TARGET ?? path.join(process.cwd(), 'data', 'previews'));
  const prune = process.argv.includes('--prune-source');
  if (fromDir === toDir) {
    console.log(`[migrate-previews] source and destination are the same (${toDir}); nothing to do.`);
    return;
  }
  if (!fs.existsSync(fromDir)) {
    console.log(`[migrate-previews] source dir does not exist: ${fromDir}; nothing to do.`);
    return;
  }
  await fs.promises.mkdir(toDir, { recursive: true });

  const { validateMontageFile } = await import('../lib/preview/ffmpeg');
  const names = (await fs.promises.readdir(fromDir)).filter(
    (n) => n.endsWith('.preview.mp4') || n.endsWith('.json') || n.endsWith('.sprite.jpg'),
  );
  names.sort();

  let copied = 0;
  let skipped = 0;
  let invalid: string[] = [];
  for (const name of names) {
    const src = path.join(fromDir, name);
    const dst = path.join(toDir, name);
    const isClip = name.endsWith('.preview.mp4');
    if (fs.existsSync(dst)) {
      if (!isClip) {
        skipped++;
        continue;
      }
      const check = await validateMontageFile(dst, {
        minDurationSec: 2,
        maxBytes: 4 * 1024 * 1024,
        timeoutMs: 30_000,
      }).catch(() => null);
      if (check?.ok) {
        skipped++;
        continue;
      }
      // Destination exists but is invalid/corrupt: fall through and re-copy.
    }
    const tmp = `${dst}.migrating-${process.pid}`;
    await fs.promises.copyFile(src, tmp);
    if (isClip) {
      const check = await validateMontageFile(tmp, {
        minDurationSec: 2,
        maxBytes: 4 * 1024 * 1024,
        timeoutMs: 30_000,
      }).catch(() => null);
      if (!check?.ok) {
        invalid.push(name);
        await fs.promises.rm(tmp, { force: true });
        continue;
      }
    }
    await fs.promises.rename(tmp, dst);
    copied++;
  }

  console.log(
    `[migrate-previews] from=${fromDir} to=${toDir} copied=${copied} skipped(valid)=${skipped} invalid=${invalid.length}`,
  );
  if (invalid.length > 0) console.log(`[migrate-previews] invalid clips kept at source: ${invalid.join(', ')}`);

  if (prune && invalid.length === 0) {
    // Only prune files whose destination copy is verified present.
    let pruned = 0;
    for (const name of names) {
      const dst = path.join(toDir, name);
      if (!fs.existsSync(dst)) continue;
      if (name.endsWith('.preview.mp4')) {
        const check = await validateMontageFile(dst, {
          minDurationSec: 2,
          maxBytes: 4 * 1024 * 1024,
          timeoutMs: 30_000,
        }).catch(() => null);
        if (!check?.ok) continue;
      }
      await fs.promises.rm(path.join(fromDir, name), { force: true });
      pruned++;
    }
    console.log(`[migrate-previews] pruned ${pruned} verified source files`);
  }
}

main().catch((err) => {
  console.error('[migrate-previews] failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
