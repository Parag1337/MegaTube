/**
 * VINOVO integration: sanitized provider error type and message helpers.
 *
 * Provider errors must never expose API credentials, signed URLs, upload
 * server tokens, filesystem paths or raw upstream bodies. Every message in a
 * VinovoError is constructed by our own code from a fixed vocabulary; the
 * helpers below additionally redact URLs / `key=` patterns as defense in
 * depth before anything is persisted to the database or logged.
 */

export type VinovoErrorCode =
  | 'not_configured'
  | 'network'
  | 'timeout'
  | 'aborted'
  | 'rate_limited'
  | 'http'
  | 'auth'
  | 'bad_response'
  | 'upload_failed'
  | 'source_failed'
  | 'invalid_url'
  | 'permanent'
  | 'internal';

export interface VinovoErrorOptions {
  retryable?: boolean;
  httpStatus?: number;
  code?: VinovoErrorCode;
}

export class VinovoError extends Error {
  readonly code: VinovoErrorCode;
  readonly retryable: boolean;
  readonly httpStatus?: number;

  constructor(code: VinovoErrorCode, message: string, options: VinovoErrorOptions = {}) {
    super(message);
    this.name = 'VinovoError';
    this.code = options.code ?? code;
    this.retryable = options.retryable ?? false;
    if (options.httpStatus !== undefined) this.httpStatus = options.httpStatus;
  }
}

function apiKeyPattern(): RegExp | null {
  const key = process.env.VINOVO_API_KEY?.trim();
  if (!key || key.length < 4) return null;
  return new RegExp(key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
}

/** Strip URLs/query credentials and bound length. Never throws. */
export function sanitizeVinovoText(input: unknown, fallback = 'VINOVO request failed.', maxLength = 240): string {
  let text = typeof input === 'string' ? input : input instanceof Error ? input.message : '';
  if (!text) return fallback;
  text = text
    .replace(/https?:\/\/\S+/gi, '[redacted]')
    .replace(/(?:^|[?&])key=[^&\s]+/gi, '[redacted]')
    .replace(/(api_key|token|secret|password)\s*[=:]\s*\S+/gi, '$1=[redacted]')
    .replace(/\bsk_[A-Za-z0-9_-]{6,}\b/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim();
  const keyPattern = apiKeyPattern();
  if (keyPattern) text = text.replace(keyPattern, '[redacted]');
  if (!text) return fallback;
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

/**
 * Best-effort classification of an unknown failure. Non-VinovoError causes
 * use a fixed fallback message so raw Node/undici messages (which can embed
 * request URLs) never reach storage or logs.
 */
export function vinovoErrorMessage(err: unknown, fallback = 'VINOVO request failed.'): string {
  if (err instanceof VinovoError) {
    return sanitizeVinovoText(err.message, fallback);
  }
  if (err && typeof err === 'object' && (err as { name?: string }).name === 'AbortError') {
    return 'VINOVO request was cancelled.';
  }
  return sanitizeVinovoText(fallback, fallback);
}

/**
 * Safe, loggable error code for any failure: our VinovoError.code, or the
 * Prisma/Postgres code (e.g. "P2021", "42P01") when present. Codes never
 * contain credentials or URLs, unlike raw messages from lower layers.
 */
export function vinovoErrorCode(err: unknown): string {
  if (err instanceof VinovoError) return err.code;
  if (err && typeof err === 'object') {
    const code = (err as { code?: unknown }).code;
    // Prisma meta may carry the driver SQLSTATE instead of a top-level code.
    const metaCode = (err as { meta?: { code?: unknown } }).meta?.code;
    for (const candidate of [code, metaCode]) {
      if (typeof candidate === 'string' && /^[A-Za-z0-9_]{2,12}$/.test(candidate)) return candidate;
    }
    const name = (err as { name?: unknown }).name;
    if (typeof name === 'string' && /^[A-Za-z0-9_]{2,40}$/.test(name)) return name;
  }
  return 'unknown';
}

/** True only for failures that are safe to retry automatically. */
export function isRetryableVinovoError(err: unknown): boolean {
  if (err instanceof VinovoError) return err.retryable;
  return false;
}

export function toVinovoError(
  err: unknown,
  fallbackCode: VinovoErrorCode = 'internal',
  fallbackMessage = 'VINOVO request failed.',
  fallbackRetryable = false,
): VinovoError {
  if (err instanceof VinovoError) return err;
  return new VinovoError(fallbackCode, sanitizeVinovoText(fallbackMessage, fallbackMessage), {
    retryable: fallbackRetryable,
  });
}
