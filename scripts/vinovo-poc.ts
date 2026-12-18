/**
 * Single-video MEGA -> VINOVO migration proof of concept.
 *
 * Usage: npx tsx scripts/vinovo-poc.ts <videoId> [a|b|both]
 *
 * Approach A: submit a short-lived MEGA temporary download URL (the
 *   encrypted blob URL from `a=g g=1`) to VINOVO remote upload and report
 *   the resulting file's processing state. MEGA private files are
 *   client-side encrypted, so this is expected to transfer ciphertext.
 * Approach B: decrypt-download the file to a local temp file (streaming,
 *   megajs decrypt), upload it to VINOVO, poll processing, and compare a
 *   VINOVO thumbnail frame against a locally extracted frame.
 *
 * Never deletes or modifies any MEGA file. Never prints secrets or signed
 * URLs (hosts/lengths only). Local decrypted temp file is removed at the
 * end unless POC_KEEP=1.
 */
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { decrypt } from 'megajs';

const execFileP = promisify(execFile);

function loadEnvFile(p: string): void {
  try {
    for (const line of fs.readFileSync(p, 'utf8').split('\n')) {
      const m = line.match(/^([^#=]+)=(.*)$/);
      if (m && !process.env[m[1].trim()]) {
        process.env[m[1].trim()] = m[2].trim().replace(/^"|"$/g, '');
      }
    }
  } catch {
    // optional
  }
}
loadEnvFile('.env');
loadEnvFile('.env.local');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  const videoId = Number(process.argv[2]);
  const mode = (process.argv[3] ?? 'both').toLowerCase();
  if (!Number.isInteger(videoId) || videoId <= 0) {
    console.error('usage: tsx scripts/vinovo-poc.ts <videoId> [a|b|both]');
    process.exit(2);
  }
  const { prisma } = await import('../lib/db');
  const { withMegaSession } = await import('../lib/sync/session-cache');
  const { getTemporaryDownloadUrl } = await import('../lib/mega/account');
  const { decryptSecret } = await import('../lib/mega/envelope');
  const { keepAliveFetch } = await import('../lib/net-resilience');
  const { VinovoClient } = await import('../lib/vinovo/client');

  const video = await prisma.video.findUnique({
    where: { id: videoId },
    include: { megaAccount: { select: { id: true, encryptedSession: true, status: true } } },
  });
  if (!video || !video.megaAccountId || !video.megaNodeId || !video.fileKeyEncrypted || !video.megaAccount) {
    console.error('POC_FAIL video not found or missing MEGA linkage');
    process.exit(1);
  }
  const size = video.fileSize === null ? null : Number(video.fileSize);
  console.log(`video id=${video.id} account=${video.megaAccountId} node=${video.megaNodeId} size=${size} file=${video.megaFilename}`);

  const client = new VinovoClient();
  const freshTempUrl = (): Promise<{ url: string; size: number | null }> =>
    withMegaSession(video.megaAccountId!, video.megaAccount!.encryptedSession, (storage) =>
      getTemporaryDownloadUrl(storage, video.megaNodeId!),
    );

  // ---------------------------------------------------------------- Approach A
  if (mode === 'a' || mode === 'both') {
    console.log('\n=== Approach A: VINOVO remote upload of MEGA temporary URL ===');
    try {
      const tmp = await freshTempUrl();
      console.log(`tempUrl host=${new URL(tmp.url).hostname} len=${tmp.url.length} reportedSize=${tmp.size}`);
      const submitted = await client.uploadFromUrl(tmp.url, {
        title: `poc-a-${video.id}`,
      });
      console.log(`submitted filecode=${submitted.filecode} slots used=${submitted.usedSlots}/${submitted.totalSlots}`);
      const deadline = Date.now() + 4 * 60_000;
      let lastStatus = '';
      while (Date.now() < deadline) {
        const [entries, info] = await Promise.all([
          client.remoteUploadStatus(submitted.filecode).catch((e: Error) => `ERR ${e.message}`),
          client.fileInfo([submitted.filecode]).catch(() => []),
        ]);
        const st = Array.isArray(entries) ? entries[0]?.status ?? '?' : entries;
        const inf = Array.isArray(info) ? info[0] : undefined;
        const line = `remote=${st} infoStatus=${inf?.status ?? '?'} canplay=${inf?.canplay ?? '?'}`;
        if (line !== lastStatus) {
          console.log(line);
          lastStatus = line;
        }
        if (st === 'complete' || st === 'error') break;
        if (inf && (inf.ready || inf.failed)) break;
        await sleep(10_000);
      }
      const info = await client.fileInfo([submitted.filecode]);
      const img = await client.fileImage(submitted.filecode).catch(() => null);
      console.log(`A_RESULT info=${JSON.stringify(info[0] ?? null)}`);
      console.log(`A_RESULT single_img_present=${Boolean(img?.singleImg)}`);
      console.log(
        'A_VERDICT: ' +
          (info[0]?.ready
            ? 'VINOVO reports playable. WARNING: bytes fetched were MEGA ciphertext; verify visually before trusting.'
            : info[0]?.failed
              ? 'VINOVO processing FAILED for the remotely fetched bytes (expected for encrypted MEGA blobs).'
              : `INCONCLUSIVE within window; last info=${JSON.stringify(info[0] ?? null)}`),
      );
    } catch (e) {
      console.log(`A_RESULT FAIL ${e instanceof Error ? e.message : 'unknown'}`);
    }
  }

  // ---------------------------------------------------------------- Approach B
  if (mode === 'b' || mode === 'both') {
    console.log('\n=== Approach B: decrypt-download locally, then upload file ===');
    const ext = path.extname(video.megaFilename) || '.mp4';
    const dir = fs.mkdtempSync(path.join('/tmp/opencode', 'vinovo-poc-'));
    const localPath = path.join(dir, `source${ext}`);
    try {
      const tmp = await freshTempUrl();
      const fileKey = decryptSecret(video.fileKeyEncrypted);
      const res = await keepAliveFetch(tmp.url);
      if (!res.ok || !res.body) throw new Error(`MEGA ciphertext fetch failed HTTP ${res.status}`);
      const decryptor = decrypt(fileKey, { start: 0, disableVerification: true });
      const nodeUpstream = Readable.fromWeb(res.body as never);
      await pipeline(
        nodeUpstream,
        decryptor as never,
        fs.createWriteStream(localPath),
      );
      const st = await fs.promises.stat(localPath);
      console.log(`downloaded bytes=${st.size} expected=${size} match=${size === null || st.size === size}`);
      const probe = await execFileP('ffprobe', [
        '-v', 'error', '-show_entries', 'format=duration,size,format_name',
        '-of', 'default=noprint_wrappers=1', localPath,
      ]).catch((e: Error) => ({ stdout: `ffprobe failed: ${e.message.slice(0, 120)}` }));
      console.log(`local ffprobe:\n${probe.stdout.trim()}`);

      const framePath = path.join(dir, 'local-frame.jpg');
      await execFileP('ffmpeg', ['-y', '-v', 'error', '-ss', '2', '-i', localPath, '-frames:v', '1', framePath])
        .catch(() => undefined);
      console.log(`local frame extracted=${fs.existsSync(framePath)}`);

      const uploaded = await client.uploadVideo({
        filePath: localPath,
        filename: video.megaFilename,
        size: st.size,
        contentType: video.mimeType ?? undefined,
        onProgress: (sent, total) => {
          if (sent >= total) console.log(`upload complete bytes=${sent}`);
        },
      });
      console.log(`uploaded filecode=${uploaded.filecode} canplayAtUpload=${uploaded.canplay}`);

      const deadline = Date.now() + 10 * 60_000;
      let last = '';
      let ready = false;
      while (Date.now() < deadline) {
        const info = await client.fileInfo([uploaded.filecode]);
        const e = info[0];
        const line = `status=${e?.status ?? '?'} canplay=${e?.canplay ?? '?'} ready=${e?.ready ?? '?'}`;
        if (line !== last) {
          console.log(`poll ${line}`);
          last = line;
        }
        if (e?.ready) { ready = true; break; }
        if (e?.failed) break;
        await sleep(15_000);
      }
      const check = await client.fileCheck([uploaded.filecode]);
      const img = await client.fileImage(uploaded.filecode);
      console.log(`B_RESULT ready=${ready} check=${JSON.stringify(check[0] ?? null)} single_img=${img?.singleImg ?? 'none'}`);
      console.log(
        'B_VERDICT: ' +
          (ready
            ? 'VINOVO verified a playable copy (file/info ready + file/check). Compare frames: local vs VINOVO single_img.'
            : 'Did NOT reach ready state within window; see poll lines above.'),
      );
      if (img?.singleImg && fs.existsSync(framePath)) {
        console.log(`local_frame=${framePath}`);
        const vinovoFrame = path.join(dir, 'vinovo-frame.jpg');
        const r = await fetch(img.singleImg).catch(() => null);
        if (r?.ok) {
          fs.writeFileSync(vinovoFrame, Buffer.from(await r.arrayBuffer()));
          console.log(`vinovo_frame=${vinovoFrame}`);
        }
      }
      console.log(`POC_DIR=${dir}`);
    } catch (e) {
      console.log(`B_RESULT FAIL ${e instanceof Error ? e.message : 'unknown'}`);
    } finally {
      if (process.env.POC_KEEP !== '1') {
        // Keep only frames? No: remove decrypted video, keep dir path note above.
        try { fs.readdirSync(dir).forEach((f) => { if (f.startsWith('source')) fs.rmSync(path.join(dir, f), { force: true }); }); } catch { /* ignore */ }
      }
    }
  }
  await prisma.$disconnect();
}

main().then(() => process.exit(0), (e) => { console.error('POC_FAIL', e instanceof Error ? e.message : e); process.exit(1); });
