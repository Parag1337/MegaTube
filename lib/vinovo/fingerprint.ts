/**
 * Stable identity of a MEGA video's bytes for mapping invalidation.
 * A changed node id, size or MEGA modification timestamp is a changed source;
 * the old VINOVO copy is never deleted by VINOVO/MegaTube, only no longer
 * referenced as the current source's mirror.
 */

export interface VinovoSourceIdentity {
  megaNodeId: string | null;
  fileSize: bigint | number | null;
  megaModifiedAt: Date | string | null;
}

function normalizeTs(value: Date | string | null): string {
  if (value === null) return '0';
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? '0' : value.toISOString();
  }
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '0' : d.toISOString();
}

export function sourceFingerprintFor(identity: VinovoSourceIdentity): string {
  const size = identity.fileSize === null ? 'unknown' : String(identity.fileSize);
  return `${identity.megaNodeId ?? 'missing'}:${size}:${normalizeTs(identity.megaModifiedAt)}`;
}
