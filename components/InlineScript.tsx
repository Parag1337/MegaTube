'use client';

/**
 * Inline script that executes synchronously during HTML parsing on the
 * server, but renders as an inert `text/plain` data block on the client.
 *
 * React 19 warns when a `<script>` is created while rendering on the client
 * ("Encountered a script tag while rendering React component"). Rendering
 * `text/plain` on the client keeps the script from being treated as an
 * executable script there (so no warning and no attempt to re-run it), while
 * the server-rendered HTML keeps `text/javascript` so it still runs before
 * first paint. `suppressHydrationWarning` covers the attribute mismatch.
 */
export function InlineScript({ html }: { html: string }) {
  return (
    <script
      type={typeof window === 'undefined' ? 'text/javascript' : 'text/plain'}
      suppressHydrationWarning
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
