/**
 * VINOVO client settings. Every knob is environment-overridable so ops can
 * tune bounds without code changes. The API key is only ever read here and
 * passed directly to the VINOVO API request (query/body); it is never logged,
 * returned to clients, or persisted.
 */

import os from 'node:os';
import path from 'node:path';

function numEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = Number(process.env[name]);
  if (!Number.isFinite(raw)) return fallback;
  return Math.min(Math.max(raw, min), max);
}

function intEnv(name: string, fallback: number, min: number, max: number): number {
  return Math.floor(numEnv(name, fallback, min, max));
}

export function vinovoApiKey(): string | null {
  const key = process.env.VINOVO_API_KEY?.trim();
  return key ? key : null;
}

export function vinovoConfigured(): boolean {
  return vinovoApiKey() !== null;
}

/** VINOVO API base (HTTPS only). */
export function vinovoApiBaseUrl(): string {
  const raw = process.env.VINOVO_API_BASE_URL?.trim() || 'https://api.vinovo.si/api/';
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:') return 'https://api.vinovo.si/api/';
    return raw.endsWith('/') ? raw : `${raw}/`;
  } catch {
    return 'https://api.vinovo.si/api/';
  }
}

/** Documented VINOVO limit is 10 requests/second; never allow more. */
export function vinovoRateLimitPerSec(): number {
  return intEnv('VINOVO_RATE_LIMIT_PER_SEC', 8, 1, 10);
}

export function vinovoRequestTimeoutMs(): number {
  return intEnv('VINOVO_REQUEST_TIMEOUT_MS', 20_000, 500, 120_000);
}

export function vinovoUploadTimeoutMs(): number {
  return intEnv('VINOVO_UPLOAD_TIMEOUT_MS', 30 * 60_000, 1_000, 6 * 60 * 60_000);
}

export function vinovoSourceTimeoutMs(): number {
  return intEnv('VINOVO_SOURCE_TIMEOUT_MS', 30 * 60_000, 1_000, 6 * 60 * 60_000);
}

export function vinovoJobTimeoutMs(): number {
  return intEnv('VINOVO_JOB_TIMEOUT_MS', 90 * 60_000, 5_000, 12 * 60 * 60_000);
}

/** Automatic periodic scan/verification interval. */
export function vinovoSyncIntervalMs(): number {
  return intEnv('VINOVO_SYNC_INTERVAL_MS', 5 * 60_000, 1_000, 24 * 60 * 60_000);
}

/**
 * Automatic full synchronization interval (MEGA scan -> mapping reconcile ->
 * VINOVO verification). Default: every 24 hours.
 */
export function vinovoAutoSyncIntervalMs(): number {
  return intEnv('VINOVO_AUTO_SYNC_INTERVAL_MS', 24 * 60 * 60_000, 60_000, 7 * 24 * 60 * 60_000);
}

export function vinovoWorkerPollMs(): number {
  return intEnv('VINOVO_WORKER_POLL_MS', 3_000, 100, 60_000);
}

export function vinovoProcessingPollMs(): number {
  return intEnv('VINOVO_PROCESSING_POLL_MS', 15_000, 50, 5 * 60_000);
}

export function vinovoMaxAttempts(): number {
  return intEnv('VINOVO_MAX_ATTEMPTS', 3, 1, 10);
}

export function vinovoRetryBaseMs(): number {
  return intEnv('VINOVO_RETRY_BASE_MS', 60_000, 50, 60 * 60_000);
}

export function vinovoRetryMaxMs(): number {
  return intEnv('VINOVO_RETRY_MAX_MS', 30 * 60_000, 50, 24 * 60 * 60_000);
}

export function retryBackoffMs(attempts: number): number {
  const n = Math.max(1, Math.floor(attempts));
  return Math.min(vinovoRetryBaseMs() * 2 ** (n - 1), vinovoRetryMaxMs());
}

export function vinovoVerifyIntervalMs(): number {
  return intEnv('VINOVO_VERIFY_INTERVAL_MS', 24 * 60 * 60_000, 100, 30 * 24 * 60 * 60_000);
}

export function vinovoLeaseMs(): number {
  return intEnv('VINOVO_LEASE_MS', 120_000, 500, 30 * 60_000);
}

export function vinovoHeartbeatMs(): number {
  return intEnv('VINOVO_HEARTBEAT_MS', Math.max(250, Math.floor(vinovoLeaseMs() / 3)), 100, 10 * 60_000);
}

export function vinovoTempDir(): string {
  const raw = process.env.VINOVO_TEMP_DIR?.trim();
  if (raw && raw.length > 0) return path.resolve(raw);
  // Disk-backed by default (same convention as the media cache under
  // ./data): os.tmpdir() is tmpfs/RAM on many Linux setups, and a single
  // video here can be ~1GB. In Docker /app/data is the volume mount.
  void os;
  return path.join(process.cwd(), 'data', 'vinovo-tmp');
}

/** Legacy combined concurrency knob (fallback for download/upload). */
export function vinovoConcurrency(): number {
  return intEnv('VINOVO_CONCURRENCY', 1, 1, 8);
}

/** Concurrent MEGA downloads in the parallel pipeline (default 6, bounded 1-8). */
export function vinovoDownloadConcurrency(): number {
  return intEnv('VINOVO_DOWNLOAD_CONCURRENCY', numEnv('VINOVO_CONCURRENCY', 6, 1, 8), 1, 8);
}

/** Concurrent VINOVO uploads in the parallel pipeline (default 6, bounded 1-8). */
export function vinovoUploadConcurrency(): number {
  return intEnv('VINOVO_UPLOAD_CONCURRENCY', numEnv('VINOVO_CONCURRENCY', 6, 1, 8), 1, 8);
}

/** Keep at least this much free disk space before starting a download. */
export function vinovoMinFreeDiskBytes(): number {
  const raw = process.env.VINOVO_MIN_FREE_DISK_BYTES?.trim();
  if (!raw) return 1024 * 1024 * 1024;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 1024 * 1024 * 1024;
}

export function vinovoTempOrphanMaxAgeMs(): number {
  return intEnv('VINOVO_TEMP_ORPHAN_MAX_AGE_MS', 30 * 60_000, 0, 7 * 24 * 60 * 60_000);
}

export function vinovoWorkerDisabled(): boolean {
  const raw = process.env.VINOVO_WORKER_DISABLED?.trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

/** Max filecodes per `/file/check` or `/file/info` call. */
export function vinovoBatchSize(): number {
  return intEnv('VINOVO_BATCH_SIZE', 25, 1, 100);
}

/** Abort a transfer with no byte progress for this long (stall watchdog). */
export function vinovoStallTimeoutMs(): number {
  return intEnv('VINOVO_STALL_TIMEOUT_MS', 180_000, 10_000, 30 * 60_000);
}

/** Grace period before a stale PROCESSING mapping is marked for retry. */
export function vinovoProcessingTimeoutMs(): number {
  return intEnv('VINOVO_PROCESSING_TIMEOUT_MS', 60 * 60_000, 1_000, 24 * 60 * 60_000);
}
