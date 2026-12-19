/**
 * Server-side VINOVO API client (Node only).
 *
 * Endpoints implemented from the documented VINOVO API:
 *   GET  /account/info
 *   GET  /upload/server
 *   POST <upload server URL>  (multipart: api_key, file)
 *   GET  /upload/url  (remote upload from a public HTTPS URL)
 *   GET  /urlupload/list | /urlupload/status | /urlupload/slots | /urlupload/actions
 *   GET  /file/check?file_code=a,b
 *   GET  /file/info?file_code=a,b
 *   GET  /file/image?file_code=
 *   GET  /folder/create?name=
 *
 * NOTE (verified by scripts/vinovo-poc.ts against the live API): remote
 * upload cannot migrate private MEGA files - a mega.nz share URL stalls
 * ("working", ~0 bytes) and a short-lived MEGA temp URL errors instantly,
 * and the temp URL serves ciphertext anyway. Migration therefore uses
 * the decrypt-download + POST upload path, which is proven playable.
 *
 * Every request passes through a process-wide sliding-window limiter (the
 * documented API limit is 10 requests/second), carries the key only in the
 * request (never in logs or error messages), and is bounded by a hard
 * timeout. Uploads stream the file from disk with manual multipart framing
 * and an exact Content-Length, so the file is never buffered in memory.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import {
  vinovoApiBaseUrl,
  vinovoApiKey,
  vinovoRateLimitPerSec,
  vinovoRequestTimeoutMs,
  vinovoUploadTimeoutMs,
} from './config';
import { VinovoError } from './errors';
import {
  canonicalVinovoDownloadUrl,
  canonicalVinovoEmbedUrl,
  isAllowedUploadServerUrl,
  isAllowedVinovoImageUrl,
  isAllowedVinovoPublicUrl,
  isValidVinovoFilecode,
} from './url';
import type {
  VinovoAccountInfo,
  VinovoFileCheckEntry,
  VinovoFileImageEntry,
  VinovoFileInfoEntry,
  VinovoFileListEntry,
  VinovoFileListResult,
  VinovoFolderListResult,
  VinovoRemoteSlots,
  VinovoRemoteUploadEntry,
  VinovoRemoteUploadResult,
  VinovoUploadResult,
} from './types';

// ---------------------------------------------------------------------------
// Rate limiter
// ---------------------------------------------------------------------------

export interface VinovoRateLimiter {
  acquire(signal?: AbortSignal): Promise<void>;
}

function abortError(): Error {
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Sliding-window limiter: reserves request start slots so at most `limit`
 * requests start in any contiguous 1-second window. Concurrent callers each
 * get their own future slot without holding a lock while sleeping.
 */
export class SlidingWindowRateLimiter implements VinovoRateLimiter {
  private reservations: number[] = [];
  private chain: Promise<void> = Promise.resolve();
  private readonly limitProvider: () => number;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly windowMs: number;

  constructor(opts: {
    limit: number | (() => number);
    now?: () => number;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
    windowMs?: number;
  }) {
    this.limitProvider = typeof opts.limit === 'function' ? opts.limit : () => opts.limit as number;
    this.now = opts.now ?? (() => Date.now());
    this.sleep = opts.sleep ?? defaultSleep;
    this.windowMs = opts.windowMs ?? 1000;
  }

  async acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw abortError();
    let waitMs = 0;
    const run = this.chain.then(() => {
      if (signal?.aborted) throw abortError();
      const now = this.now();
      const rawLimit = Math.floor(this.limitProvider());
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(10, rawLimit)) : 1;
      this.reservations = this.reservations.filter((t) => t > now - this.windowMs);
      let slot = now;
      if (this.reservations.length >= limit) {
        const reference = this.reservations[this.reservations.length - limit];
        slot = Math.max(now, reference + this.windowMs);
      }
      this.reservations.push(slot);
      if (this.reservations.length > limit * 2) {
        this.reservations.splice(0, this.reservations.length - limit * 2);
      }
      waitMs = Math.max(0, slot - now);
    });
    this.chain = run.catch(() => {});
    await run;
    if (waitMs > 0) await this.sleep(waitMs, signal);
  }
}

const globalForLimiter = globalThis as unknown as {
  __vinovoRateLimiter?: SlidingWindowRateLimiter;
};

export function sharedVinovoRateLimiter(): SlidingWindowRateLimiter {
  if (!globalForLimiter.__vinovoRateLimiter) {
    globalForLimiter.__vinovoRateLimiter = new SlidingWindowRateLimiter({
      limit: () => vinovoRateLimitPerSec(),
    });
  }
  return globalForLimiter.__vinovoRateLimiter;
}

export function __resetVinovoRateLimiterForTests(): void {
  delete globalForLimiter.__vinovoRateLimiter;
}

// ---------------------------------------------------------------------------
// Response parsing helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  return typeof value === 'string' ? value : String(value);
}

function optionalString(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  return null;
}

function truthyFlag(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 'true';
}

function parseHttpStatusValue(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.floor(value);
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

function httpStatusError(status: number, context: string): VinovoError {
  if (status === 401 || status === 403) {
    return new VinovoError('auth', 'VINOVO rejected the API credentials.', {
      retryable: false,
      httpStatus: status,
    });
  }
  if (status === 429) {
    return new VinovoError('rate_limited', 'VINOVO rate limit reached. Try again shortly.', {
      retryable: true,
      httpStatus: status,
    });
  }
  if (status === 408 || status >= 500) {
    return new VinovoError('http', `VINOVO is temporarily unavailable (HTTP ${status}).`, {
      retryable: true,
      httpStatus: status,
    });
  }
  return new VinovoError('http', `VINOVO rejected the ${context} request (HTTP ${status}).`, {
    retryable: false,
    httpStatus: status,
  });
}

function envelopeError(statusValue: unknown, context: string): VinovoError | null {
  if (statusValue === undefined || statusValue === null) return null;
  const status = parseHttpStatusValue(statusValue);
  if (status === 200) return null;
  if (status !== null) return httpStatusError(status, context);
  const text = String(statusValue).trim().toLowerCase();
  if (text === 'ok' || text === 'success' || text === 'true') return null;
  return new VinovoError('bad_response', `VINOVO rejected the ${context} request.`, {
    retryable: false,
  });
}

function unwrapEnvelope(json: unknown, context: string): unknown {
  if (isRecord(json) && Object.prototype.hasOwnProperty.call(json, 'result')) {
    const envelope = envelopeError(json.status, context);
    if (envelope) throw envelope;
    return json.result;
  }
  return json;
}

function entryList(payload: unknown): Record<string, unknown>[] {
  if (Array.isArray(payload)) {
    return payload.filter(isRecord);
  }
  if (!isRecord(payload)) return [];
  if (
    Object.prototype.hasOwnProperty.call(payload, 'filecode') ||
    Object.prototype.hasOwnProperty.call(payload, 'file_code') ||
    Object.prototype.hasOwnProperty.call(payload, 'status')
  ) {
    // A single direct entry, OR an envelope status object (caller checked
    // envelope status before reaching here when `result` was present).
    if (typeof payload.status === 'number' || typeof payload.status === 'string') {
      if (!('filecode' in payload) && !('file_code' in payload)) return [];
    }
    return [payload];
  }
  // Defensive: object keyed by filecode.
  const out: Record<string, unknown>[] = [];
  for (const [key, value] of Object.entries(payload)) {
    if (isRecord(value)) out.push({ filecode: key, ...value });
  }
  return out;
}

function parseUploadPayload(json: unknown): Record<string, unknown> {
  const payload = unwrapEnvelope(json, 'upload');
  if (Array.isArray(payload)) {
    const found = payload.find(
      (entry): entry is Record<string, unknown> =>
        isRecord(entry) && (entry.filecode !== undefined || entry.file_code !== undefined),
    );
    if (found) return found;
    throw new VinovoError('bad_response', 'VINOVO returned an invalid upload response.', {
      retryable: false,
    });
  }
  if (isRecord(payload)) {
    if (payload.filecode !== undefined || payload.file_code !== undefined) return payload;
    // Some responses may nest the upload result under `files`.
    if (Array.isArray(payload.files)) return parseUploadPayload(payload.files);
    if (isRecord(payload.data)) return parseUploadPayload(payload.data);
  }
  throw new VinovoError('bad_response', 'VINOVO returned an invalid upload response.', {
    retryable: false,
  });
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export type VinovoFetch = (
  input: string,
  init?: RequestInit & { duplex?: 'half' },
) => Promise<Response>;

export interface VinovoClientOptions {
  apiKey?: string | null;
  baseUrl?: string;
  fetch?: VinovoFetch;
  limiter?: VinovoRateLimiter;
  requestTimeoutMs?: number | (() => number);
  uploadTimeoutMs?: number | (() => number);
}

export interface VinovoUploadParams {
  filePath: string;
  filename: string;
  size: number;
  contentType?: string;
  onProgress?: (sent: number, total: number) => void;
  signal?: AbortSignal;
}

function resolveNumber(value: number | (() => number) | undefined, fallback: () => number): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'function') return value();
  return fallback();
}

function sanitizeMultipartFilename(input: string): string {
  const base = input.replace(/\\/g, '/').split('/').pop() ?? 'video.mp4';
  const cleaned = base.replace(/[\r\n"\\]/g, '_').trim();
  return cleaned.slice(0, 180) || 'video.mp4';
}

export class VinovoClient {
  private readonly opts: VinovoClientOptions;

  constructor(opts: VinovoClientOptions = {}) {
    this.opts = opts;
  }

  private apiKey(): string {
    const key = this.opts.apiKey !== undefined ? this.opts.apiKey : vinovoApiKey();
    const trimmed = typeof key === 'string' ? key.trim() : '';
    if (!trimmed) {
      throw new VinovoError('not_configured', 'VINOVO is not configured on this server.', {
        retryable: false,
      });
    }
    return trimmed;
  }

  private fetchImpl(): VinovoFetch {
    if (this.opts.fetch) return this.opts.fetch;
    return globalThis.fetch.bind(globalThis) as VinovoFetch;
  }

  private limiter(): VinovoRateLimiter {
    return this.opts.limiter ?? sharedVinovoRateLimiter();
  }

  private requestTimeout(): number {
    return resolveNumber(this.opts.requestTimeoutMs, vinovoRequestTimeoutMs);
  }

  private uploadTimeout(): number {
    return resolveNumber(this.opts.uploadTimeoutMs, vinovoUploadTimeoutMs);
  }

  private buildUrl(path: string, query: Record<string, string>, key: string): string {
    const base = this.opts.baseUrl ?? vinovoApiBaseUrl();
    let parsedBase: URL;
    try {
      parsedBase = new URL(base);
    } catch {
      throw new VinovoError('invalid_url', 'Invalid VINOVO API base URL.', { retryable: false });
    }
    if (parsedBase.protocol !== 'https:') {
      throw new VinovoError('invalid_url', 'Invalid VINOVO API base URL.', { retryable: false });
    }
    const normalizedBase = base.endsWith('/') ? base : `${base}/`;
    let url: URL;
    try {
      url = new URL(path.replace(/^\/+/, ''), normalizedBase);
    } catch {
      throw new VinovoError('invalid_url', 'Invalid VINOVO API request URL.', { retryable: false });
    }
    url.searchParams.set('key', key);
    for (const [name, value] of Object.entries(query)) {
      url.searchParams.set(name, value);
    }
    return url.toString();
  }

  private async requestJson(
    path: string,
    query: Record<string, string> = {},
    signal?: AbortSignal,
  ): Promise<unknown> {
    const key = this.apiKey();
    const url = this.buildUrl(path, query, key);
    const controller = new AbortController();
    let timedOut = false;
    let callerAborted = false;
    const timeoutMs = this.requestTimeout();
    const onCallerAbort = () => {
      callerAborted = true;
      controller.abort();
    };
    if (signal) {
      if (signal.aborted) {
        throw new VinovoError('aborted', 'VINOVO request was cancelled.', { retryable: false });
      }
      signal.addEventListener('abort', onCallerAbort, { once: true });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    try {
      await this.limiter().acquire(controller.signal);
      const res = await this.fetchImpl()(url, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: controller.signal,
      });
      if (!res.ok) {
        if (res.body) await res.body.cancel().catch(() => {});
        throw httpStatusError(res.status, 'API');
      }
      let text: string;
      try {
        text = await res.text();
      } catch {
        if (timedOut) {
          throw new VinovoError('timeout', 'VINOVO request timed out.', { retryable: true });
        }
        if (callerAborted || signal?.aborted) {
          throw new VinovoError('aborted', 'VINOVO request was cancelled.', { retryable: false });
        }
        throw new VinovoError('network', 'Could not read the VINOVO response.', {
          retryable: true,
        });
      }
      if (!text.trim()) {
        throw new VinovoError('bad_response', 'VINOVO returned an empty response.', {
          retryable: true,
        });
      }
      try {
        return JSON.parse(text);
      } catch {
        throw new VinovoError('bad_response', 'VINOVO returned an invalid response.', {
          retryable: true,
        });
      }
    } catch (err) {
      if (err instanceof VinovoError) throw err;
      if (callerAborted || signal?.aborted) {
        throw new VinovoError('aborted', 'VINOVO request was cancelled.', { retryable: false });
      }
      if (timedOut) {
        throw new VinovoError('timeout', 'VINOVO request timed out.', { retryable: true });
      }
      if (err && typeof err === 'object' && (err as { name?: string }).name === 'AbortError') {
        throw new VinovoError('aborted', 'VINOVO request was cancelled.', { retryable: false });
      }
      throw new VinovoError('network', 'Could not reach VINOVO.', { retryable: true });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onCallerAbort);
    }
  }

  /** GET /account/info — reported values returned verbatim as strings. */
  async accountInfo(signal?: AbortSignal): Promise<VinovoAccountInfo> {
    const json = await this.requestJson('account/info', {}, signal);
    const payload = unwrapEnvelope(json, 'account info');
    if (!isRecord(payload)) {
      throw new VinovoError('bad_response', 'VINOVO returned an invalid account response.', {
        retryable: true,
      });
    }
    const hasFields =
      payload.email !== undefined ||
      payload.balance !== undefined ||
      payload.storage_used !== undefined ||
      payload.storageUsed !== undefined;
    if (!hasFields) {
      const envelope = envelopeError(payload.status, 'account info');
      if (envelope) throw envelope;
      throw new VinovoError('bad_response', 'VINOVO returned an invalid account response.', {
        retryable: true,
      });
    }
    return {
      email: stringValue(payload.email),
      balance: stringValue(payload.balance),
      storageUsed: stringValue(payload.storage_used ?? payload.storageUsed),
    };
  }

  /** GET /upload/server — returns the validated upload-server URL. */
  async getUploadServer(signal?: AbortSignal): Promise<string> {
    const json = await this.requestJson('upload/server', {}, signal);
    const payload = unwrapEnvelope(json, 'upload server');
    let candidate: unknown = payload;
    if (isRecord(payload)) {
      const envelope = envelopeError(payload.status, 'upload server');
      if (envelope) throw envelope;
      candidate = payload.url ?? payload.server ?? payload.upload_url;
    }
    if (!isAllowedUploadServerUrl(candidate)) {
      throw new VinovoError('invalid_url', 'VINOVO returned an invalid upload server URL.', {
        retryable: false,
      });
    }
    return candidate.trim();
  }

  /**
   * POST a video to the VINOVO upload server as multipart/form-data with
   * manual boundary + Content-Length, streaming from disk (no whole-file
   * buffering). Progress reports only source file bytes sent, not framing.
   */
  async uploadFile(serverUrl: string, params: VinovoUploadParams): Promise<VinovoUploadResult> {
    const apiKey = this.apiKey();
    if (!isAllowedUploadServerUrl(serverUrl)) {
      throw new VinovoError('invalid_url', 'VINOVO upload server URL is invalid.', {
        retryable: false,
      });
    }
    const size = params.size;
    if (!Number.isFinite(size) || size < 0) {
      throw new VinovoError('source_failed', 'Source file size is invalid.', { retryable: false });
    }
    try {
      const st = await fs.promises.stat(params.filePath);
      if (!st.isFile() || st.size !== size) {
        throw new VinovoError('source_failed', 'Source file changed before upload.', {
          retryable: true,
        });
      }
    } catch (err) {
      if (err instanceof VinovoError) throw err;
      throw new VinovoError('source_failed', 'Could not read the source file for upload.', {
        retryable: true,
      });
    }

    const boundary = `----megatubeVinovo${crypto.randomBytes(12).toString('hex')}`;
    const filename = sanitizeMultipartFilename(params.filename);
    const contentType = params.contentType?.trim() || 'application/octet-stream';
    const prefix = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="api_key"\r\n\r\n${apiKey}\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
        `Content-Type: ${contentType}\r\n\r\n`,
      'utf8',
    );
    const suffix = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    const contentLength = prefix.length + size + suffix.length;

    const controller = new AbortController();
    let timedOut = false;
    let callerAborted = false;
    const timeoutMs = this.uploadTimeout();
    const onCallerAbort = () => {
      callerAborted = true;
      controller.abort();
    };
    if (params.signal) {
      if (params.signal.aborted) {
        throw new VinovoError('aborted', 'VINOVO upload was cancelled.', { retryable: false });
      }
      params.signal.addEventListener('abort', onCallerAbort, { once: true });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    const fileStream = fs.createReadStream(params.filePath);
    let streamFailure: VinovoError | null = null;
    const chunkSource = (async function* (): AsyncGenerator<Buffer> {
      let sent = 0;
      try {
        yield prefix;
        for await (const raw of fileStream) {
          const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array);
          sent += chunk.length;
          if (sent > size) {
            throw new VinovoError('source_failed', 'Source file changed during upload.', {
              retryable: true,
            });
          }
          params.onProgress?.(sent, size);
          yield chunk;
        }
        if (sent !== size) {
          throw new VinovoError('source_failed', 'Source file changed during upload.', {
            retryable: true,
          });
        }
        yield suffix;
      } catch (err) {
        streamFailure =
          err instanceof VinovoError
            ? err
            : new VinovoError('source_failed', 'Could not read the source file for upload.', {
                retryable: true,
              });
        throw streamFailure;
      } finally {
        fileStream.destroy();
      }
    })();

    const nodeBody = Readable.from(chunkSource, { objectMode: false });
    const webBody = Readable.toWeb(nodeBody) as unknown as BodyInit;

    try {
      await this.limiter().acquire(controller.signal);
      if (streamFailure) throw streamFailure;
      const res = await this.fetchImpl()(serverUrl, {
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': String(contentLength),
          accept: 'application/json',
        },
        body: webBody,
        duplex: 'half',
        signal: controller.signal,
      });
      if (!res.ok) {
        if (res.body) await res.body.cancel().catch(() => {});
        throw httpStatusError(res.status, 'upload');
      }
      let text: string;
      try {
        text = await res.text();
      } catch {
        if (timedOut) {
          throw new VinovoError('timeout', 'VINOVO upload timed out.', { retryable: true });
        }
        if (callerAborted || params.signal?.aborted) {
          throw new VinovoError('aborted', 'VINOVO upload was cancelled.', { retryable: false });
        }
        throw new VinovoError('bad_response', 'VINOVO returned an invalid upload response.', {
          retryable: false,
        });
      }
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        // A malformed 200 after the server may already have stored a file;
        // do NOT auto-retry into a duplicate remote upload.
        throw new VinovoError('bad_response', 'VINOVO returned an invalid upload response.', {
          retryable: false,
        });
      }
      const payload = parseUploadPayload(json);
      const rawCode = payload.filecode ?? payload.file_code;
      if (!isValidVinovoFilecode(rawCode)) {
        throw new VinovoError('bad_response', 'VINOVO returned an invalid file code.', {
          retryable: false,
        });
      }
      const filecode = rawCode;
      const embedRaw = payload.embed_url ?? payload.embedUrl;
      const downloadRaw = payload.download_url ?? payload.downloadUrl;
      if (embedRaw !== undefined && embedRaw !== null && !isAllowedVinovoPublicUrl(embedRaw)) {
        throw new VinovoError('bad_response', 'VINOVO returned an invalid playback URL.', {
          retryable: false,
        });
      }
      if (
        downloadRaw !== undefined &&
        downloadRaw !== null &&
        !isAllowedVinovoPublicUrl(downloadRaw)
      ) {
        throw new VinovoError('bad_response', 'VINOVO returned an invalid download URL.', {
          retryable: false,
        });
      }
      const embedUrl =
        typeof embedRaw === 'string' && isAllowedVinovoPublicUrl(embedRaw)
          ? embedRaw.trim()
          : canonicalVinovoEmbedUrl(filecode);
      const downloadUrl =
        typeof downloadRaw === 'string' && isAllowedVinovoPublicUrl(downloadRaw)
          ? downloadRaw.trim()
          : canonicalVinovoDownloadUrl(filecode);
      return {
        filecode,
        embedUrl,
        downloadUrl,
        title: typeof payload.title === 'string' ? payload.title : null,
        canplay: truthyFlag(payload.canplay),
      };
    } catch (err) {
      if (err instanceof VinovoError) throw err;
      if (streamFailure) throw streamFailure;
      if (callerAborted || params.signal?.aborted) {
        throw new VinovoError('aborted', 'VINOVO upload was cancelled.', { retryable: false });
      }
      if (timedOut) {
        throw new VinovoError('timeout', 'VINOVO upload timed out.', { retryable: true });
      }
      if (err && typeof err === 'object' && (err as { name?: string }).name === 'AbortError') {
        throw new VinovoError('aborted', 'VINOVO upload was cancelled.', { retryable: false });
      }
      throw new VinovoError('network', 'Could not reach VINOVO to upload the video.', {
        retryable: true,
      });
    } finally {
      clearTimeout(timer);
      params.signal?.removeEventListener('abort', onCallerAbort);
      fileStream.destroy();
      try {
        await nodeBody.destroy();
      } catch {
        // ignore stream cleanup errors
      }
    }
  }

  /**
   * GET /upload/url — ask VINOVO to fetch a file from a public HTTPS URL.
   * The server-side fetcher downloads exactly what that URL serves; for
   * MEGA private nodes that is the ENCRYPTED blob, not playable media, so
   * callers must verify canplay/processing afterwards (see POC script).
   */
  async uploadFromUrl(
    remoteUrl: string,
    opts?: { title?: string; folderId?: string; signal?: AbortSignal },
  ): Promise<VinovoRemoteUploadResult> {
    if (!isAllowedUploadServerUrl(remoteUrl)) {
      throw new VinovoError('invalid_url', 'Remote upload URL is invalid.', { retryable: false });
    }
    const query: Record<string, string> = { url: remoteUrl };
    if (opts?.title) query.new_title = opts.title.slice(0, 240);
    if (opts?.folderId && /^\d+$/.test(opts.folderId) && opts.folderId !== '0') {
      query.fld_id = opts.folderId;
    }
    const json = await this.requestJson('upload/url', query, opts?.signal);
    const payload = unwrapEnvelope(json, 'remote upload');
    if (!isRecord(payload)) {
      throw new VinovoError('bad_response', 'VINOVO returned an invalid remote upload response.', {
        retryable: false,
      });
    }
    // Live shape (verified against the API): the envelope nests the file
    // one level deeper - result: { total_slots, used_slots, result:
    // { filecode, embed_url, download_url } } - while older docs show a
    // flat result. Accept both, preferring the nested file object.
    const nested = isRecord(payload.result) ? payload.result : null;
    const file = nested && (nested.filecode !== undefined || nested.file_code !== undefined)
      ? nested
      : payload;
    const rawCode = file.filecode ?? file.file_code;
    if (!isValidVinovoFilecode(rawCode)) {
      throw new VinovoError('bad_response', 'VINOVO returned an invalid file code.', {
        retryable: false,
      });
    }
    const top = isRecord(json) ? json : {};
    return {
      filecode: rawCode,
      embedUrl:
        typeof file.embed_url === 'string' && isAllowedVinovoPublicUrl(file.embed_url)
          ? file.embed_url.trim()
          : canonicalVinovoEmbedUrl(rawCode),
      downloadUrl:
        typeof file.download_url === 'string' && isAllowedVinovoPublicUrl(file.download_url)
          ? file.download_url.trim()
          : canonicalVinovoDownloadUrl(rawCode),
      totalSlots: parseHttpStatusValue(payload.total_slots ?? top.total_slots),
      usedSlots: parseHttpStatusValue(payload.used_slots ?? top.used_slots),
    };
  }

  private parseRemoteEntries(payload: unknown): VinovoRemoteUploadEntry[] {
    const rows = Array.isArray(payload)
      ? payload.filter(isRecord)
      : isRecord(payload)
        ? [payload]
        : [];
    const out: VinovoRemoteUploadEntry[] = [];
    for (const row of rows) {
      const filecode = stringValue(row.file_code ?? row.filecode);
      if (!filecode) continue;
      out.push({
        filecode,
        status: typeof row.status === 'string' ? row.status : String(row.status ?? ''),
        remoteUrl: optionalString(row.remote_url),
        bytesDownloaded: parseHttpStatusValue(row.bytes_downloaded),
        bytesTotal: parseHttpStatusValue(row.bytes_total),
        downloadUrl:
          typeof row.download_url === 'string' && isAllowedVinovoPublicUrl(row.download_url)
            ? row.download_url.trim()
            : null,
        created: optionalString(row.created),
      });
    }
    return out;
  }

  /** GET /urlupload/list */
  async remoteUploadList(opts?: { signal?: AbortSignal }): Promise<VinovoRemoteUploadEntry[]> {
    const json = await this.requestJson('urlupload/list', {}, opts?.signal);
    return this.parseRemoteEntries(unwrapEnvelope(json, 'remote upload list'));
  }

  /** GET /urlupload/status?file_code=… */
  async remoteUploadStatus(
    filecode: string,
    opts?: { signal?: AbortSignal },
  ): Promise<VinovoRemoteUploadEntry[]> {
    if (!isValidVinovoFilecode(filecode)) return [];
    const json = await this.requestJson(
      'urlupload/status',
      { file_code: filecode },
      opts?.signal,
    );
    return this.parseRemoteEntries(unwrapEnvelope(json, 'remote upload status'));
  }

  /** GET /urlupload/slots */
  async remoteUploadSlots(opts?: { signal?: AbortSignal }): Promise<VinovoRemoteSlots> {
    const json = await this.requestJson('urlupload/slots', {}, opts?.signal);
    const top = isRecord(json) ? json : {};
    const envelope = envelopeError(top.status, 'remote upload slots');
    if (envelope) throw envelope;
    return {
      totalSlots: parseHttpStatusValue(top.total_slots),
      usedSlots: parseHttpStatusValue(top.used_slots),
    };
  }

  /** GET /urlupload/actions — delete_code removes one transfer record. */
  async remoteUploadDelete(
    filecode: string,
    opts?: { signal?: AbortSignal },
  ): Promise<void> {
    if (!isValidVinovoFilecode(filecode)) {
      throw new VinovoError('invalid_url', 'Invalid file code.', { retryable: false });
    }
    const json = await this.requestJson(
      'urlupload/actions',
      { delete_code: filecode },
      opts?.signal,
    );
    unwrapEnvelope(json, 'remote upload actions');
  }

  /** GET /file/image?file_code=… — single/thumb/splash image URLs. */
  async fileImage(
    filecode: string,
    opts?: { signal?: AbortSignal },
  ): Promise<VinovoFileImageEntry | null> {
    if (!isValidVinovoFilecode(filecode)) return null;
    const json = await this.requestJson('file/image', { file_code: filecode }, opts?.signal);
    const payload = unwrapEnvelope(json, 'file image');
    const entries = entryList(payload);
    const entry = entries.find((e) => stringValue(e.filecode ?? e.file_code) === filecode);
    if (!entry) return null;
    const publicUrl = (v: unknown): string | null =>
      typeof v === 'string' && isAllowedVinovoImageUrl(v) ? v.trim() : null;
    return {
      filecode,
      singleImg: publicUrl(entry.single_img),
      thumbImg: publicUrl(entry.thumb_img),
      splashImg: publicUrl(entry.splash_img),
    };
  }

  /** GET /folder/create?name=… — returns the new folder id. */
  async createFolder(
    name: string,
    opts?: { parentId?: string; signal?: AbortSignal },
  ): Promise<string> {
    const cleaned = name.replace(/[\r\n]/g, ' ').trim().slice(0, 120);
    if (!cleaned) {
      throw new VinovoError('invalid_url', 'Folder name is invalid.', { retryable: false });
    }
    const query: Record<string, string> = { name: cleaned };
    if (opts?.parentId && /^\d+$/.test(opts.parentId) && opts.parentId !== '0') {
      query.parent_id = opts.parentId;
    }
    const json = await this.requestJson('folder/create', query, opts?.signal);
    const payload = unwrapEnvelope(json, 'folder create');
    const fldId =
      isRecord(payload) && payload.fld_id !== undefined
        ? String(payload.fld_id).trim()
        : '';
    if (!/^\d+$/.test(fldId)) {
      throw new VinovoError('bad_response', 'VINOVO returned an invalid folder response.', {
        retryable: false,
      });
    }
    return fldId;
  }

  /** Resolve upload server + upload in one operation. */
  async uploadVideo(params: VinovoUploadParams): Promise<VinovoUploadResult> {
    const serverUrl = await this.getUploadServer(params.signal);
    return this.uploadFile(serverUrl, params);
  }

  /** GET /file/check?file_code=a,b */
  async fileCheck(
    filecodes: string[],
    opts?: { signal?: AbortSignal },
  ): Promise<VinovoFileCheckEntry[]> {
    const codes = [...new Set(filecodes.filter(isValidVinovoFilecode))];
    if (codes.length === 0) return [];
    const json = await this.requestJson('file/check', { file_code: codes.join(',') }, opts?.signal);
    const payload = unwrapEnvelope(json, 'file check');
    const entries = entryList(payload);
    const out: VinovoFileCheckEntry[] = [];
    for (const entry of entries) {
      const filecode = stringValue(entry.filecode ?? entry.file_code);
      if (!filecode) continue;
      const rawStatus = entry.status;
      const status =
        typeof rawStatus === 'string'
          ? rawStatus
          : rawStatus === null || rawStatus === undefined
            ? 'Not found'
            : String(rawStatus);
      out.push({
        filecode,
        status,
        active: status.trim().toLowerCase() === 'active',
      });
    }
    return out;
  }

  private parseFileListEntries(rows: unknown): VinovoFileListEntry[] {
    if (!Array.isArray(rows)) return [];
    const out: VinovoFileListEntry[] = [];
    for (const entry of rows) {
      if (!isRecord(entry)) continue;
      const filecode = stringValue(entry.filecode ?? entry.file_code);
      if (!filecode) continue;
      const rawStatus = entry.status;
      const status =
        typeof rawStatus === 'number'
          ? rawStatus
          : typeof rawStatus === 'string'
            ? rawStatus
            : null;
      const image = (v: unknown): string | null =>
        typeof v === 'string' && isAllowedVinovoImageUrl(v) ? v.trim() : null;
      out.push({
        filecode,
        status,
        canplay: truthyFlag(entry.canplay),
        title: optionalString(entry.title),
        size: optionalString(entry.size),
        length: optionalString(entry.length),
        views: optionalString(entry.views),
        uploaded: optionalString(entry.uploaded),
        singleImg: image(entry.single_img),
        splashImg: image(entry.splash_img),
      });
    }
    return out;
  }

  /** GET /file/list — documented file listing (max 200 per page). */
  async fileList(
    opts?: { page?: number; perPage?: number; searchTerm?: string; fldId?: string; signal?: AbortSignal },
  ): Promise<VinovoFileListResult> {
    const query: Record<string, string> = {
      page: String(Math.max(1, Math.floor(opts?.page ?? 1))),
      per_page: String(Math.min(200, Math.max(1, Math.floor(opts?.perPage ?? 50)))),
    };
    if (opts?.searchTerm?.trim()) query.search_term = opts.searchTerm.trim().slice(0, 120);
    if (opts?.fldId && /^\d+$/.test(opts.fldId)) query.fld_id = opts.fldId;
    const json = await this.requestJson('file/list', query, opts?.signal);
    const payload = unwrapEnvelope(json, 'file list');
    const record = isRecord(payload) ? payload : {};
    return {
      files: this.parseFileListEntries(record.files),
      totalPages: parseHttpStatusValue(record.total_pages),
      resultsTotal: parseHttpStatusValue(record.results_total ?? record.results),
    };
  }

  /** GET /file/rename?file_code=…&title=… — renames the VINOVO title. */
  async fileRename(
    filecode: string,
    title: string,
    opts?: { signal?: AbortSignal },
  ): Promise<void> {
    if (!isValidVinovoFilecode(filecode)) {
      throw new VinovoError('invalid_url', 'Invalid file code.', { retryable: false });
    }
    const cleaned = title.replace(/[\r\n]/g, ' ').trim().slice(0, 240);
    if (!cleaned) {
      throw new VinovoError('invalid_url', 'The new display title is invalid.', { retryable: false });
    }
    const json = await this.requestJson(
      'file/rename',
      { file_code: filecode, title: cleaned },
      opts?.signal,
    );
    const payload = unwrapEnvelope(json, 'file rename');
    if (payload !== true && payload !== 'true' && payload !== 1 && payload !== '1') {
      throw new VinovoError('bad_response', 'VINOVO did not confirm the rename.', {
        retryable: false,
      });
    }
  }

  /** GET /file/move?file_code=…&fld_id=… */
  async fileMove(
    filecode: string,
    fldId: string,
    opts?: { signal?: AbortSignal },
  ): Promise<void> {
    if (!isValidVinovoFilecode(filecode)) {
      throw new VinovoError('invalid_url', 'Invalid file code.', { retryable: false });
    }
    if (!/^\d+$/.test(fldId)) {
      throw new VinovoError('invalid_url', 'Invalid folder id.', { retryable: false });
    }
    const json = await this.requestJson(
      'file/move',
      { file_code: filecode, fld_id: fldId },
      opts?.signal,
    );
    const payload = unwrapEnvelope(json, 'file move');
    if (payload !== true && payload !== 'true' && payload !== 1 && payload !== '1') {
      throw new VinovoError('bad_response', 'VINOVO did not confirm the move.', {
        retryable: false,
      });
    }
  }

  /** GET /folder/rename?fld_id=…&name=… */
  async renameFolder(
    fldId: string,
    name: string,
    opts?: { signal?: AbortSignal },
  ): Promise<void> {
    if (!/^\d+$/.test(fldId) || fldId === '0') {
      throw new VinovoError('invalid_url', 'Invalid folder id.', { retryable: false });
    }
    const cleaned = name.replace(/[\r\n]/g, ' ').trim().slice(0, 120);
    if (!cleaned) {
      throw new VinovoError('invalid_url', 'Folder name is invalid.', { retryable: false });
    }
    const json = await this.requestJson(
      'folder/rename',
      { fld_id: fldId, name: cleaned },
      opts?.signal,
    );
    const payload = unwrapEnvelope(json, 'folder rename');
    if (payload !== true && payload !== 'true' && payload !== 1 && payload !== '1') {
      throw new VinovoError('bad_response', 'VINOVO did not confirm the folder rename.', {
        retryable: false,
      });
    }
  }

  /** GET /folder/list — folders and files in a folder (0 = root). */
  async folderList(
    opts?: { fldId?: string; page?: number; perPage?: number; signal?: AbortSignal },
  ): Promise<VinovoFolderListResult> {
    const query: Record<string, string> = {
      fld_id: opts?.fldId && /^\d+$/.test(opts.fldId) ? opts.fldId : '0',
      page: String(Math.max(1, Math.floor(opts?.page ?? 1))),
      per_page: String(Math.min(200, Math.max(1, Math.floor(opts?.perPage ?? 50)))),
    };
    const json = await this.requestJson('folder/list', query, opts?.signal);
    const payload = unwrapEnvelope(json, 'folder list');
    const record = isRecord(payload) ? payload : {};
    const folders: Array<{ id: string; name: string }> = [];
    if (Array.isArray(record.folders)) {
      for (const f of record.folders) {
        if (!isRecord(f)) continue;
        const id = stringValue(f.fld_id);
        const name = stringValue(f.name);
        if (id) folders.push({ id, name });
      }
    }
    return { folders, files: this.parseFileListEntries(record.files) };
  }

  /**
   * Resolve a fresh VINOVO download link. The API documents download URLs in
   * file/list responses and canonical /d/<filecode> links; we verify the file
   * is still active via /file/check and return the canonical HTTPS link.
   */
  async freshDownloadUrl(
    filecode: string,
    opts?: { signal?: AbortSignal },
  ): Promise<{ filecode: string; url: string }> {
    if (!isValidVinovoFilecode(filecode)) {
      throw new VinovoError('invalid_url', 'Invalid file code.', { retryable: false });
    }
    const check = await this.fileCheck([filecode], opts);
    const entry = check.find((e) => e.filecode === filecode);
    if (!entry || !entry.active) {
      throw new VinovoError('permanent', 'The VINOVO copy is not active.', { retryable: false });
    }
    return { filecode, url: canonicalVinovoDownloadUrl(filecode) };
  }

  /** GET /file/info?file_code=a,b */
  async fileInfo(
    filecodes: string[],
    opts?: { signal?: AbortSignal },
  ): Promise<VinovoFileInfoEntry[]> {
    const codes = [...new Set(filecodes.filter(isValidVinovoFilecode))];
    if (codes.length === 0) return [];
    const json = await this.requestJson('file/info', { file_code: codes.join(',') }, opts?.signal);
    const payload = unwrapEnvelope(json, 'file info');
    const entries = entryList(payload);
    const out: VinovoFileInfoEntry[] = [];
    for (const entry of entries) {
      const filecode = stringValue(entry.filecode ?? entry.file_code);
      if (!filecode) continue;
      const rawStatus = entry.status;
      const status =
        typeof rawStatus === 'number'
          ? rawStatus
          : typeof rawStatus === 'string'
            ? rawStatus
            : null;
      const canplay = truthyFlag(entry.canplay);
      const statusNum = parseHttpStatusValue(status);
      const lower = status === null ? '' : String(status).trim().toLowerCase();
      out.push({
        filecode,
        status,
        canplay,
        ready: statusNum === 200 && canplay,
        failed: lower === 'error' || lower === 'removed',
        title: optionalString(entry.title),
        size: optionalString(entry.size),
        length: optionalString(entry.length),
        singleImg:
          typeof entry.single_img === 'string' && isAllowedVinovoImageUrl(entry.single_img)
            ? entry.single_img.trim()
            : null,
        splashImg:
          typeof entry.splash_img === 'string' && isAllowedVinovoImageUrl(entry.splash_img)
            ? entry.splash_img.trim()
            : null,
      });
    }
    return out;
  }
}

export function createVinovoClient(options?: VinovoClientOptions): VinovoClient {
  return new VinovoClient(options);
}
