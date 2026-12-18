/**
 * URL/filecode validation shared by the server client, worker and UI.
 * Pure module with no Node-only imports so components can use it too.
 */

const PUBLIC_VINOVO_HOSTS = ['vinovo.to', 'vinovo.si'] as const;

/** Image URLs are served from VINOVO's CDN host (e.g. fs-*.vincdn.net). */
const IMAGE_VINOVO_HOSTS = ['vinovo.to', 'vinovo.si', 'vincdn.net'] as const;

/** HTTPS image URL on a VINOVO-owned host (page hosts or the CDN). */
export function isAllowedVinovoImageUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const value = raw.trim();
  if (!value || value.length > 2048) return false;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:') return false;
    if (url.username || url.password) return false;
    const host = url.hostname.toLowerCase();
    return IMAGE_VINOVO_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
  } catch {
    return false;
  }
}

/** Embed/download links returned by VINOVO must be HTTPS on vinovo.to/si. */
export function isAllowedVinovoPublicUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const value = raw.trim();
  if (!value || value.length > 2048) return false;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:') return false;
    if (url.username || url.password) return false;
    const host = url.hostname.toLowerCase();
    return PUBLIC_VINOVO_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
  } catch {
    return false;
  }
}

function isPrivateOrLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  if (host === '::1' || host === '0:0:0:0:0:0:0:1' || host === '0.0.0.0') return true;
  if (/^(127|10|0)\./.test(host)) return true;
  if (/^192\.168\./.test(host)) return true;
  if (/^169\.254\./.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
  if (/^\[?fe80:/i.test(host) || /^\[?fc/i.test(host) || /^\[?fd/i.test(host)) return true;
  // Single-label hostnames (no dot) are never a public CDN endpoint.
  if (!host.includes('.')) return true;
  return false;
}

/**
 * Upload server URL is returned by the trusted VINOVO API. It legitimately
 * lives on VINOVO's CDN hosts (not only vinovo.to/si), so require HTTPS and
 * reject localhost/private/credentialed URLs instead of pinning one hostname.
 */
export function isAllowedUploadServerUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const value = raw.trim();
  if (!value || value.length > 2048) return false;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:') return false;
    if (url.username || url.password) return false;
    if (url.port && url.port !== '443') return false;
    if (isPrivateOrLocalHost(url.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

/** VINOVO file codes are short opaque identifiers safe in query strings. */
export function isValidVinovoFilecode(raw: unknown): raw is string {
  return typeof raw === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(raw);
}

export function canonicalVinovoEmbedUrl(filecode: string): string {
  return `https://vinovo.to/e/${encodeURIComponent(filecode)}`;
}

export function canonicalVinovoDownloadUrl(filecode: string): string {
  return `https://vinovo.to/d/${encodeURIComponent(filecode)}`;
}
