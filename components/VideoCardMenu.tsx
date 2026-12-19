'use client';

/**
 * One YouTube-style ⋮ action menu per video card: Add/Remove Watchlist,
 * Save/Unsave, Download, Rename and Delete (the last two for private/owned
 * videos only - the API enforces ownership regardless). A single
 * permanent-looking button opens the menu; nothing else sits over the
 * thumbnail.
 *
 * Menu clicks never open the video: every pointer/click event inside the
 * menu is stopped, and the parent card ignores events from [data-card-menu]
 * as a second guard. Works with mouse and touch.
 */

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { DotsIcon } from '@/components/icons';
import { startDownload, startVinovoDownload } from '@/components/downloadClient';
import { useSessionState } from '@/components/useSession';
import { VideoRenameDialog } from '@/components/VideoRenameDialog';
import { VideoDeleteDialog } from '@/components/VideoDeleteDialog';

interface VideoCardMenuProps {
  videoId: number;
  creator: { slug: string; name: string } | null;
  /** True for owned private videos - gates the Rename/Delete options. */
  isPrivate?: boolean;
  /** VINOVO-only import (no MEGA original): download resolves via VINOVO. */
  vinovoOnly?: boolean;
  /** Current MEGA filename (rename dialog initial value). */
  megaFilename?: string;
  /** Display title (delete confirmation + fallback filename). */
  title?: string;
}

/**
 * Pure, unit-testable route check: true only for the Shuffle page, which
 * lives at /search with the exact `#random` command as `q`.
 *
 * Shuffle order is an ephemeral per-page-load server seed (see
 * app/search/page.tsx): the address bar carries NO seed, so ANY server
 * re-execution (including router.refresh()) mints a fresh seed and a fresh
 * ordering. Card-level mutations (watchlist/save) carry their own UI state
 * locally in this menu + the API, so revalidating the server grid on
 * Shuffle can only destroy the order - never update visible state.
 * Collection pages (Watchlist, Saved) DO need the refresh so removals
 * disappear from their server-rendered grids.
 */
export function isShuffleLocation(pathname: string | null | undefined, search: string | null | undefined): boolean {
  if (pathname !== '/search') return false;
  try {
    const q = new URLSearchParams(search ?? '').get('q');
    return q !== null && q.trim() === '#random';
  } catch {
    return false;
  }
}

/** Runtime wrapper: reads the live address bar (client-only, call on user action). */
function isOnShufflePage(): boolean {
  try {
    if (typeof window === 'undefined') return false;
    return isShuffleLocation(window.location.pathname, window.location.search);
  } catch {
    return false;
  }
}

export function VideoCardMenu({
  videoId,
  isPrivate = false,
  vinovoOnly = false,
  megaFilename = '',
  title = '',
}: VideoCardMenuProps) {
  // Shared shell session (one fetch per route) instead of a per-card fetch.
  const { user, loading } = useSessionState();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [watchlisted, setWatchlisted] = useState(false);
  const [saved, setSaved] = useState(false);
  const [signedIn, setSignedIn] = useState(true);
  const [busy, setBusy] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState('');
  const [renameOpen, setRenameOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  // Close on outside tap/click or Escape (same pattern as the shell menus).
  useEffect(() => {
    if (!open) return;
    function onDown(e: PointerEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') setOpen(false);
    }
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open ]);

  // Load membership lazily on first open so grids don't fire 2N requests.
  useEffect(() => {
    if (!open || loaded || !user) return;
    let cancelled = false;
    (async () => {
      try {
        const [w, s] = await Promise.all([
          fetch(`/api/watchlist/${videoId}`),
          fetch(`/api/saved/${videoId}`),
        ]);
        if (w.status === 401 || s.status === 401) {
          if (!cancelled) setSignedIn(false);
          return;
        }
        if (!w.ok || !s.ok) throw new Error('Could not load list status.');
        const [wd, sd] = await Promise.all([w.json(), s.json()]);
        if (!cancelled) {
          setWatchlisted(Boolean(wd.onWatchlist));
          setSaved(Boolean(sd.saved));
          setLoaded(true);
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Something went wrong.');
      }
    })().catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open, loaded, user, videoId]);

  async function toggle(kind: 'watchlist' | 'saved') {
    const active = kind === 'watchlist' ? watchlisted : saved;
    setBusy(true);
    setError('');
    try {
      const res = await fetch(`/api/${kind}/${videoId}`, { method: active ? 'DELETE' : 'POST' });
      if (res.status === 401) {
        setSignedIn(false);
        return;
      }
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        throw new Error((data as { error?: string } | null)?.error || 'Request failed.');
      }
      if (kind === 'watchlist') setWatchlisted(!active);
      else setSaved(!active);
      // Collection pages are server-rendered: refresh their data without a
      // full page reload so removals disappear from the grid.
      // Shuffle is the exception: its order is an ephemeral per-page-load
      // server seed with no seed in the URL, so a refresh would mint a NEW
      // seed and reshuffle the whole page. VIDEO ORDER (server grid props)
      // and VIDEO STATE (this menu's local watchlisted/saved flags, already
      // updated above) stay separate here - skip the refresh to preserve
      // the current shuffle order.
      if (!isOnShufflePage()) {
        router.refresh();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  }

  async function download() {
    setDownloading(true);
    setError('');
    try {
      if (vinovoOnly) {
        const err = await startVinovoDownload(videoId);
        if (err) setError(err);
        else setOpen(false);
        return;
      }
      const result = await startDownload(videoId, {
        onJobUpdate: (job) => {
          if (job.status === 'failed') {
            setError(job.error ?? 'The download failed. Retry it.');
          }
        },
      });
      if (result.started) {
        setOpen(false);
      } else if (result.reason === 'busy') {
        // Double-click collapsed into the in-flight download - just close.
        setOpen(false);
      } else {
        setError(result.message ?? 'Could not start the download.');
      }
    } finally {
      setDownloading(false);
    }
  }

  const itemCls =
    'flex w-full items-center gap-3 px-4 py-2.5 text-left text-sm text-foreground transition-colors hover:bg-surface-hover disabled:opacity-50';

  return (
    <div
      ref={ref}
      data-card-menu
      className="absolute right-2 top-2 z-30"
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          setError('');
          setOpen((v) => !v);
        }}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="Video actions"
        className="flex h-9 w-9 items-center justify-center rounded-full bg-black/70 text-white transition-colors hover:bg-black/90 md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100 md:group-focus-within:opacity-100"
      >
        <DotsIcon className="h-5 w-5" />
      </button>

      {open && (
        <div
          role="menu"
          aria-label="Video actions"
          className="absolute right-0 top-10 z-40 w-56 overflow-hidden rounded-xl border border-border bg-surface-raised py-1.5 shadow-2xl shadow-black/60"
        >
          {loading ? (
            <span aria-hidden className={`${itemCls} text-muted`}>
              Loading…
            </span>
          ) : !user || !signedIn ? (
            <Link
              role="menuitem"
              href="/sign-in"
              onClick={(e) => {
                e.stopPropagation();
                setOpen(false);
              }}
              className={itemCls}
            >
              Sign in to use lists
            </Link>
          ) : (
            <>
              <button
                type="button"
                role="menuitem"
                disabled={busy}
                onClick={() => toggle('watchlist')}
                className={itemCls}
              >
                {watchlisted ? 'Remove from Watchlist' : 'Add to Watchlist'}
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={busy}
                onClick={() => toggle('saved')}
                className={itemCls}
              >
                {saved ? 'Unsave video' : 'Save video'}
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={busy || downloading}
                onClick={download}
                className={itemCls}
              >
                {downloading ? 'Preparing download…' : 'Download'}
              </button>
              {isPrivate && (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setOpen(false);
                      setRenameOpen(true);
                    }}
                    className={itemCls}
                  >
                    Rename
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setOpen(false);
                      setDeleteOpen(true);
                    }}
                    className={`${itemCls} text-destructive`}
                  >
                    Delete video
                  </button>
                </>
              )}
              {error && (
                <p role="alert" className="px-4 py-2 text-xs leading-relaxed text-destructive">
                  {error}
                </p>
              )}
            </>
          )}
        </div>
      )}

      {isPrivate && renameOpen && (
        <VideoRenameDialog
          videoId={videoId}
          currentFilename={megaFilename}
          open={renameOpen}
          onClose={() => setRenameOpen(false)}
          onRenamed={() => {
            // Server-rendered grids pick up the new title/creator.
            if (!isOnShufflePage()) {
              router.refresh();
            }
          }}
        />
      )}
      {isPrivate && deleteOpen && (
        <VideoDeleteDialog
          videoId={videoId}
          videoTitle={title || megaFilename.replace(/\.[^.]+$/, '') || 'This video'}
          open={deleteOpen}
          onClose={() => setDeleteOpen(false)}
          onDeleted={() => {
            if (!isOnShufflePage()) {
              router.refresh();
            }
          }}
        />
      )}
    </div>
  );
}
