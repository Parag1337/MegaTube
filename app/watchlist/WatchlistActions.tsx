'use client';

/**
 * Bulk actions for the Watchlist page header.
 *
 * Play All opens every currently loaded watchlist video in its own new
 * browser tab (the normal video page - no playlist/queue system). All
 * window.open calls run synchronously inside the click handler so popup
 * blockers treat them as one user gesture. On paginated lists only the
 * current page's items open.
 *
 * Batch Download creates a DURABLE server batch containing every video in
 * the user's watchlist. Each item is allocated through the existing download
 * job registry (the only concurrency authority) and dispatched as a browser
 * attachment. Progress is polled once per batch, and the batch only reaches a
 * terminal state after every item is accounted for. Refreshing the page
 * resumes the active batch; a backend restart reconciles lost in-memory jobs
 * to `failed` and records them in the persistent Undownloaded list.
 *
 * Clear All is destructive: it always asks first via a confirmation dialog
 * (Cancel changes nothing), then deletes only the user's watchlist rows and
 * refreshes the grid without a full page reload. Saved Videos and History
 * are untouched.
 */

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui';
import { releaseDownloadFrame } from '@/components/downloadClient';
import {
  cancelDownloadBatch,
  createDownloadBatch,
  fetchActiveDownloadBatches,
  isBatchTerminal,
  runDownloadBatch,
  startDownloadBatch,
} from '@/components/batchDownloadClient';
import type { DownloadBatchItemView, DownloadBatchView } from '@/components/batchDownloadClient';

export interface WatchlistDownloadItem {
  id: number;
  slug: string;
  title: string;
}

function statusLabel(status: DownloadBatchItemView['status']): string {
  if (status === 'downloading') return 'Downloading';
  if (status === 'queued') return 'Queued';
  if (status === 'pending') return 'Pending';
  if (status === 'completed') return 'Downloaded';
  if (status === 'failed') return 'Failed';
  return 'Cancelled';
}

function statusTone(status: DownloadBatchItemView['status']): string {
  if (status === 'completed') return 'text-success';
  if (status === 'failed') return 'text-destructive';
  if (status === 'cancelled') return 'text-muted-light';
  if (status === 'downloading') return 'text-accent';
  return 'text-muted';
}

export function WatchlistActions({ items }: { items: WatchlistDownloadItem[] }) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [cleared, setCleared] = useState(false);
  const [error, setError] = useState('');
  const [batch, setBatch] = useState<DownloadBatchView | null>(null);
  const [busy, setBusy] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const empty = items.length === 0 || cleared;
  const running = batch !== null && !isBatchTerminal(batch.status);

  function stopPolling() {
    try {
      abortRef.current?.abort();
    } catch {
      // ignore
    }
    abortRef.current = null;
  }

  async function drive(batchId: number) {
    stopPolling();
    const aborter = new AbortController();
    abortRef.current = aborter;
    try {
      const final = await runDownloadBatch(batchId, {
        signal: aborter.signal,
        onUpdate: (next) => setBatch(next),
      });
      if (final) setBatch(final);
    } catch (err) {
      if (!(err instanceof Error && err.name === 'AbortError')) {
        setError(err instanceof Error ? err.message : 'The batch lost track of its progress.');
      }
    } finally {
      if (abortRef.current === aborter) abortRef.current = null;
    }
  }

  // Resume an active batch after a refresh/navigation. The batch rows are
  // durable; the in-memory job ids may be stale and are reconciled server-side.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const active = await fetchActiveDownloadBatches();
        if (cancelled) return;
        const candidate =
          active.find((entry) => entry.source === 'watchlist') ?? active[0] ?? null;
        if (!candidate) return;
        let current = candidate;
        if (candidate.status === 'queued') {
          current = (await startDownloadBatch(candidate.id)) ?? candidate;
          if (cancelled) return;
        }
        setBatch(current);
        void drive(current.id);
      } catch {
        // A resume failure is shown only when the user acts; never crash the page.
      }
    })();
    return () => {
      cancelled = true;
      stopPolling();
    };
    // Deliberately mount-only: resuming must not re-run on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function startBatch() {
    if (busy || running) return;
    setBusy(true);
    setError('');
    try {
      const { batch: created } = await createDownloadBatch('watchlist');
      setBatch(created);
      const started = created.status === 'queued'
        ? await startDownloadBatch(created.id)
        : created;
      if (started) setBatch(started);
      void drive(started?.id ?? created.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start the batch download.');
    } finally {
      setBusy(false);
    }
  }

  async function cancelBatch() {
    if (!batch) return;
    setError('');
    stopPolling();
    try {
      const cancelled = await cancelDownloadBatch(batch.id);
      if (cancelled) {
        setBatch(cancelled);
        for (const item of cancelled.items) {
          if (item.jobId) releaseDownloadFrame(item.jobId);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not cancel the batch.');
    }
  }

  async function retryFailed() {
    if (!batch || busy) return;
    const failedIds = batch.items
      .filter((item) => item.status === 'failed')
      .map((item) => item.videoId);
    if (failedIds.length === 0) return;
    setBusy(true);
    setError('');
    try {
      const { batch: created } = await createDownloadBatch('videos', failedIds);
      setBatch(created);
      const started = created.status === 'queued'
        ? await startDownloadBatch(created.id)
        : created;
      if (started) setBatch(started);
      void drive(started?.id ?? created.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not retry the failed videos.');
    } finally {
      setBusy(false);
    }
  }

  function playAll() {
    for (const item of items) {
      window.open(`/video/${item.slug}`, '_blank', 'noopener');
    }
  }

  async function clearAll() {
    setClearing(true);
    setError('');
    try {
      const res = await fetch('/api/watchlist', { method: 'DELETE' });
      if (!res.ok) throw new Error('Could not clear the watchlist.');
      setCleared(true);
      setConfirming(false);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong.');
    } finally {
      setClearing(false);
    }
  }

  const counts = batch?.counts;
  const done = batch !== null && isBatchTerminal(batch.status);
  const failedItems = batch?.items.filter((item) => item.status === 'failed') ?? [];
  const remaining = counts
    ? counts.pending + counts.queued + counts.downloading
    : 0;

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="primary" onClick={playAll} disabled={empty}>
        ▶ Play All
      </Button>
      <Button
        disabled={empty || running || busy}
        onClick={() => void startBatch()}
        ariaLabel="Batch download all watchlist videos"
      >
        {running ? 'Downloading…' : 'Batch Download'}
      </Button>
      <Button variant="danger" onClick={() => { setError(''); setConfirming(true); }} disabled={empty}>
        Clear All
      </Button>

      {error && (
        <p role="alert" className="w-full text-sm text-destructive">
          {error}
        </p>
      )}

      {batch && counts && (
        <div
          className="w-full rounded-2xl border border-border bg-surface p-4"
          role="status"
          aria-label="Batch download progress"
        >
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <p className="text-sm font-semibold text-foreground">
              {done
                ? batch.status === 'cancelled'
                  ? 'Batch cancelled'
                  : batch.status === 'completed'
                    ? 'Batch download complete'
                    : 'Batch download finished with errors'
                : `Downloading ${counts.terminal} of ${batch.total}`}
            </p>
            {running && (
              <button
                type="button"
                onClick={() => void cancelBatch()}
                className="inline-flex h-8 items-center rounded-full px-3 text-[13px] font-medium text-muted hover:bg-surface-hover hover:text-foreground"
              >
                Cancel batch
              </button>
            )}
          </div>

          <div
            className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-surface-raised"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={counts.progress}
            aria-label="Overall download progress"
          >
            <div
              className="h-full rounded-full bg-accent transition-[width] duration-300"
              style={{ width: `${counts.progress}%` }}
            />
          </div>

          <div className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-[13px] text-muted">
            <span>Total: <span className="font-medium text-foreground">{batch.total}</span></span>
            <span>Completed: <span className="font-medium text-foreground">{counts.completed}</span></span>
            <span>Downloading: <span className="font-medium text-foreground">{counts.downloading}</span></span>
            <span>Queued: <span className="font-medium text-foreground">{counts.queued + counts.pending}</span></span>
            <span>Failed: <span className="font-medium text-foreground">{counts.failed}</span></span>
            {counts.cancelled > 0 && (
              <span>Cancelled: <span className="font-medium text-foreground">{counts.cancelled}</span></span>
            )}
            <span>Remaining: <span className="font-medium text-foreground">{remaining}</span></span>
          </div>

          {!done && batch.current && (
            <p className="mt-1 truncate text-[13px] text-muted">
              Current: <span className="text-foreground">{batch.current.title}</span>
              {typeof batch.current.progress === 'number' && (
                <span className="text-muted-light"> — {batch.current.progress}%</span>
              )}
            </p>
          )}

          {!done && (
            <p className="mt-2 text-xs leading-relaxed text-muted">
              Keep this tab open. If your browser asks for permission to download multiple files, allow it to continue the batch.
            </p>
          )}

          {done && batch.status === 'completed' && (
            <p className="mt-3 text-[13px] text-muted">
              All {batch.total} video{batch.total === 1 ? '' : 's'} downloaded.
            </p>
          )}

          {done && batch.status !== 'completed' && (
            <div className="mt-3 border-t border-border pt-3">
              <p className="text-[13px] text-muted">
                {counts.completed} of {batch.total} downloaded
                {counts.failed > 0 ? `, ${counts.failed} failed` : ''}
                {counts.cancelled > 0 ? `, ${counts.cancelled} cancelled` : ''}.
                {counts.failed > 0 && (
                  <>
                    {' '}
                    <span className="text-foreground">{batch.undownloaded}</span> video
                    {batch.undownloaded === 1 ? ' is' : 's are'} in the Undownloaded list.
                  </>
                )}
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                {failedItems.length > 0 && (
                  <Button size="sm" onClick={() => void retryFailed()} disabled={busy}>
                    Retry failed ({failedItems.length})
                  </Button>
                )}
                {batch.undownloaded > 0 && (
                  <Button size="sm" href="/account/settings#undownloaded">
                    View Undownloaded
                  </Button>
                )}
              </div>
            </div>
          )}

          {batch.items.length > 0 && (
            <details className="mt-3 border-t border-border pt-3" open={done && batch.total <= 6}>
              <summary className="cursor-pointer text-[13px] font-medium text-muted hover:text-foreground">
                Item status ({batch.items.length})
              </summary>
              <ul className="mt-2 flex max-h-56 flex-col gap-1 overflow-y-auto pr-1">
                {batch.items.map((item) => (
                  <li key={item.id} className="flex items-baseline justify-between gap-3 text-[13px]">
                    <span className="min-w-0 truncate text-foreground">{item.title}</span>
                    <span className={`shrink-0 ${statusTone(item.status)}`}>
                      {statusLabel(item.status)}
                      {item.status === 'downloading' && typeof item.progress === 'number'
                        ? ` ${item.progress}%`
                        : ''}
                      {item.status === 'failed' && item.error ? ` — ${item.error}` : ''}
                    </span>
                  </li>
                ))}
              </ul>
            </details>
          )}

          {done && batch.undownloaded > 0 && (
            <p className="mt-2 text-xs text-muted">
              Failed videos are kept for 7 days in{' '}
              <Link href="/account/settings#undownloaded" className="font-medium text-accent hover:underline">
                Settings → Undownloaded
              </Link>
              .
            </p>
          )}
        </div>
      )}

      {confirming && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-4 sm:items-center"
          onClick={() => { if (!clearing) setConfirming(false); }}
          role="presentation"
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="clear-watchlist-title"
            className="w-full max-w-md rounded-3xl border border-border bg-surface-raised p-6"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 id="clear-watchlist-title" className="text-lg font-bold tracking-tight">
              Clear watchlist?
            </h2>
            <p className="mt-2 text-sm leading-relaxed text-muted">
              Are you sure you want to remove all videos from your watchlist?
              Your Saved Videos and History will not be affected.
            </p>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirming(false)}
                disabled={clearing}
                className="inline-flex h-10 items-center rounded-full px-4 text-sm font-medium text-muted transition-colors hover:bg-surface-hover hover:text-foreground disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={clearAll}
                disabled={clearing}
                className="inline-flex h-10 items-center rounded-full bg-destructive px-5 text-sm font-medium text-black transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                {clearing ? 'Clearing…' : 'Clear Watchlist'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
