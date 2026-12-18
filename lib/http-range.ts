/**
 * HTTP Range parsing shared by the playback and original-download routes.
 *
 * Contract:
 *   - null header            -> null (full resource, 200)
 *   - malformed header       -> 'invalid' (caller maps to 416)
 *   - suffix ranges (-N)     -> last N bytes, clamped to size
 *   - open-ended ranges (N-) -> N..size-1
 *   - closed ranges (N-M)    -> clamped to size-1
 *   - unsatisfiable (start >= size, suffix 0, empty both sides,
 *     end < start, non-integer values) -> 'invalid'
 *
 * A single range only: multi-range requests are treated as malformed
 * because neither route advertises multipart/byteranges support.
 */
export function parseRange(
  range: string | null,
  size: number,
): { start: number; end: number } | null | 'invalid' {
  if (!range) return null; // full resource
  const m = range.match(/^bytes=(\d*)-(\d*)$/);
  if (!m) return 'invalid';
  let start: number;
  let end: number;
  if (m[1] === '' && m[2] === '') return 'invalid';
  if (m[1] === '') {
    // suffix range: last N bytes
    const suffix = Number(m[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) return 'invalid';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Number(m[2]);
  }
  if (!Number.isInteger(start) || !Number.isInteger(end)) return 'invalid';
  if (start < 0 || end < start) return 'invalid';
  if (start >= size) return 'invalid';
  end = Math.min(end, size - 1);
  return { start, end };
}
