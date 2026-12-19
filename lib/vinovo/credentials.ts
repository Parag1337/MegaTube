/**
 * Per-user VINOVO credentials: encrypted storage + client resolution.
 *
 * Each MegaTube user connects their OWN VINOVO account with their OWN API
 * key. The key is AES-256-GCM encrypted at rest (same "v1." envelope format
 * as MEGA secrets) under a server-side key from the environment:
 *
 *   VINOVO_ENCRYPTION_KEY (preferred) or MEGA_SESSION_ENCRYPTION_KEY
 *   = 64 hex characters (32 bytes). Generate with: npm run keygen
 *
 * The raw key never leaves the server: API responses only ever carry the
 * masked hint ("••••a1b2"). There is deliberately NO global env-key fallback
 * for user-facing operations - an unconnected user gets a clear
 * not_configured error instead of silently using someone else's account.
 */

import crypto from 'node:crypto';
import { prisma } from '../db';
import { createVinovoClient, type VinovoClient } from './client';
import { VinovoError } from './errors';

const FORMAT_VERSION = 'v1.';

function encryptionKey(): Buffer {
  const raw = process.env.VINOVO_ENCRYPTION_KEY?.trim() || process.env.MEGA_SESSION_ENCRYPTION_KEY?.trim() || '';
  if (!/^[a-f0-9]{64}$/i.test(raw)) {
    throw new VinovoError(
      'not_configured',
      'Server encryption is not configured: set VINOVO_ENCRYPTION_KEY (or MEGA_SESSION_ENCRYPTION_KEY) to a 64-character hex key (npm run keygen).',
      { retryable: false },
    );
  }
  return Buffer.from(raw, 'hex');
}

export function hasVinovoEncryptionKey(): boolean {
  const raw = process.env.VINOVO_ENCRYPTION_KEY?.trim() || process.env.MEGA_SESSION_ENCRYPTION_KEY?.trim() || '';
  return /^[a-f0-9]{64}$/i.test(raw);
}

function b64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64UrlDecode(input: string): Buffer {
  return Buffer.from(input.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

/** Encrypt a raw API key for storage. Throws VinovoError if unconfigured. */
export function encryptVinovoApiKey(plaintext: string): string {
  const key = encryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return FORMAT_VERSION + b64Url(Buffer.concat([iv, ciphertext, tag]));
}

/** Decrypt a stored key. Throws on tamper/bad key - callers must not fall back. */
export function decryptVinovoApiKey(stored: string): string {
  if (typeof stored !== 'string' || !stored.startsWith(FORMAT_VERSION)) {
    throw new Error('Invalid stored credential format');
  }
  const key = encryptionKey();
  const raw = b64UrlDecode(stored.slice(FORMAT_VERSION.length));
  if (raw.length < 12 + 16) throw new Error('Invalid stored credential length');
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(raw.length - 16);
  const ciphertext = raw.subarray(12, raw.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

/** Masked display hint from the raw key, e.g. "••••a1b2". Never reversible. */
export function maskApiKeyHint(rawKey: string): string {
  const tail = rawKey.slice(-4);
  return `••••${tail}`;
}

/**
 * Validate user-entered key shape before any network call.
 * Returns the trimmed key or throws VinovoError('auth', ...).
 */
export function validateApiKeyInput(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new VinovoError('auth', 'Enter your VINOVO API key.', { retryable: false });
  }
  const key = raw.trim();
  if (!key) {
    throw new VinovoError('auth', 'Enter your VINOVO API key.', { retryable: false });
  }
  if (key.length > 512 || /[\s\x00-\x1f\x7f]/.test(key)) {
    throw new VinovoError('auth', 'That API key looks invalid. Paste the key exactly as shown by VINOVO.', {
      retryable: false,
    });
  }
  return key;
}

export interface StoredVinovoConnection {
  connected: boolean;
  apiKeyHint: string | null;
  connectedAt: string | null;
  lastImportAt: string | null;
  lastImportCount: number | null;
}

export async function getVinovoConnectionState(userId: string): Promise<StoredVinovoConnection> {
  const state = await prisma.vinovoSyncState.findUnique({
    where: { userId },
    select: {
      encryptedApiKey: true,
      apiKeyHint: true,
      connectedAt: true,
      lastImportAt: true,
      lastImportCount: true,
    },
  });
  return {
    connected: Boolean(state?.encryptedApiKey),
    apiKeyHint: state?.apiKeyHint ?? null,
    connectedAt: state?.connectedAt?.toISOString() ?? null,
    lastImportAt: state?.lastImportAt?.toISOString() ?? null,
    lastImportCount: state?.lastImportCount ?? null,
  };
}

/**
 * Resolve the VINOVO client for one user using THEIR stored key.
 * Throws VinovoError('not_configured') when the user has no saved key -
 * never another user's key, never the server env key.
 */
export async function createVinovoClientForUser(userId: string): Promise<VinovoClient> {
  const state = await prisma.vinovoSyncState.findUnique({
    where: { userId },
    select: { encryptedApiKey: true },
  });
  if (!state?.encryptedApiKey) {
    throw new VinovoError('not_configured', 'Connect your VINOVO account in Settings first.', {
      retryable: false,
    });
  }
  let apiKey: string;
  try {
    apiKey = decryptVinovoApiKey(state.encryptedApiKey);
  } catch {
    throw new VinovoError(
      'not_configured',
      'Your saved VINOVO credentials could not be read. Reconnect your account in Settings.',
      { retryable: false },
    );
  }
  return createVinovoClient({ apiKey });
}

/** Client built from a not-yet-saved candidate key (connection testing). */
export function createVinovoClientWithKey(apiKey: string): VinovoClient {
  return createVinovoClient({ apiKey });
}
