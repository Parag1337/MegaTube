'use client';

/**
 * Settings -> Undownloaded.
 *
 * Reads the durable Undownloaded list (Postgres, not the in-memory job map)
 * and lets the user retry one video or all of them through a normal durable
 * batch. Retry All therefore uses the same server concurrency cap as every
 * other download; it never starts a parallel transfer pool.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui';
import { ThumbImage } from '@/components/ThumbImage';
import { releaseDownloadFrame } from '@/components/downloadClient';
import {
  cancelDownloadBatch,
  createDownloadBatch,
  isBatchTerminal,
  runDownloadBatch,
  startDownloadBatch,
} from '@/components/batchDownloadClient';
import type { DownloadBatchView } from '@/components/batchDownloadClient';

interface UndownloadedItem {
  id: number;
  videoId: number;
  videoSlug: string | null;
  title: string;
  thumbnail: string | null;
  failureReason: string;
  attempts: number;
  firstFailedAt: string;
  lastFailedAt: string;
  expiresAt: string;
}

interface UndownloadedResponse {
  items?: UndownloadedItem[];
  total?: number;
  error?: string;
}

const dateFormatter = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
});

function formatDate(raw: string): string {
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? '—' : dateFormatter.format(date);
}

export function UndownloadedSettings() {
  const [items, setItems] = useState<UndownloadedItem[] | null>(null);
  const [total, setTotal] = useState(0);
  const [error, setError] = useState('');
  const [removingId, setRemovingId] = useState<number | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [batch, setBatch] = useState<DownloadBatchView | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    const response = await fetch('/api/undownloaded', { cache: 'no-store', signal });
    const data = (await response.json().catch(() => null)) as UndownloadedResponse | null;
    if (!response.ok || !data) {
      throw new Error(data?.error ?? 'Could not load the undownloaded list.');
    }
    setItems(data.items ?? []);
    setTotal(typeof data.total === 'number' ? data.total : (data.items ?? []).length);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    const run = async () => {
      try {
        const response = await fetch('/api/undownloaded', {
          cache: 'no-store',
          signal: controller.signal,
        });
        const data = (await response.json().catch(() => null)) as UndownloadedResponse | null;
        if (!active) return;
        if (!response.ok || !data) {
          throw new Error(data?.error ?? 'Could not load the undownloaded list.');
        }
        setItems(data.items ?? []);
        setTotal(typeof data.total === 'number' ? data.total : (data.items ?? []).length);
      } catch (err) {
        if (!active) return;
        if (!(err instanceof Error && err.name === 'AbortError')) {
          setError(err instanceof Error ? err.message : 'Could not load the undownloaded list.');
        }
      }
    };
    void run();
    return () => {
      active = false;
      controller.abort();
      abortRef.current?.abort();
    };
  }, []);

  async function remove(videoId: number) {
    setRemovingId(videoId);
    setError('');
    try {
      const response = await fetch(`/api/undownloaded/${videoId}`, {
        method: 'DELETE',
        cache: 'no-store',
      });
      if (!response.ok) throw new Error('Could not remove this video.');
      setItems((current) => (current ?? []).filter((item) => item.videoId !== videoId));
      setTotal((current) => Math.max(0, current - 1));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove this video.');
    } finally {
      setRemovingId(null);
    }
  }

  async function retry(videoIds?: number[]) {
    if (retrying) return;
    setRetrying(true);
    setError('');
    const aborter = new AbortController();
    abortRef.current?.abort();
    abortRef.current = aborter;
    try {
      const { batch: created } = await createDownloadBatch('undownloaded', videoIds);
      setBatch(created);
      const started =
        created.status === 'queued' ? await startDownloadBatch(created.id) : created;
      if (started) setBatch(started);
      const final = await runDownloadBatch(created.id, {
        signal: aborter.signal,
        onUpdate: (next) => setBatch(next),
      });
      if (final) setBatch(final);
      // Successes delete their Undownloaded rows server-side; failures update
      // the existing row. Reload the durable list either way.
      await load();
    } catch (err) {
      if (!(err instanceof Error && err.name === 'AbortError')) {
        setError(err instanceof Error ? err.message : 'Could not retry the undownloaded videos.');
      }
    } finally {
      if (abortRef.current === aborter) abortRef.current = null;
      setRetrying(false);
    }
  }

  async function cancelRetry() {
    if (!batch) return;
    abortRef.current?.abort();
    abortRef.current = null;
    setRetrying(false);
    try {
      const cancelled = await cancelDownloadBatch(batch.id);
      if (cancelled) {
        setBatch(cancelled);
        for (const item of cancelled.items) {
          if (item.jobId) releaseDownloadFrame(item.jobId);
        }
      }
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not cancel the retry.');
    }
  }

  const retryRunning = batch !== null && !isBatchTerminal(batch.status);
  const counts = batch?.counts;
  const itemsValue = items ?? [];
  const loading = items === null;

  return (
    <div>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id="undownloaded-heading" className="text-[15px] font-semibold">
            Undownloaded
          </h2>
          <p className="mt-1 text-sm leading-relaxed text-muted">
            Videos that failed to download are kept here for 7 days so you can retry them.
            They survive refreshes and server restarts.
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {!loading && (
            <span className="text-[13px] text-muted">
              <span className="font-semibold text-foreground">{total}</span> total
            </span>
          )}
          <Button
            size="sm"
            onClick={() => void retry()}
            disabled={loading || total === 0 || retrying || retryRunning}
          >
            {retrying && !retryRunning ? 'Starting…' : 'Retry All'}
          </Button>
        </div>
      </div>

      {error && (
        <p role="alert" className="mt-3 text-sm text-destructive">
          {error}
        </p>
      )}

      {batch && counts && (
        <div className="mt-4 rounded-xl border border-border bg-surface-raised p-3" role="status">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-[13px] font-medium text-foreground">
              {retryRunning
                ? `Retrying — ${counts.terminal} of ${batch.total} finished`
                : batch.status === 'completed'
                  ? 'Retry complete'
                  : batch.status === 'cancelled'
                    ? 'Retry cancelled'
                    : 'Retry finished with errors'}
            </p>
            {retryRunning && (
              <button
                type="button"
                onClick={() => void cancelRetry()}
                className="inline-flex h-7 items-center rounded-full px-2.5 text-xs font-medium text-muted hover:bg-surface-hover hover:text-foreground"
              >
                Cancel
              </button>
            )}
          </div>
          <div
            className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-surface-hover"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={counts.progress}
            aria-label="Retry progress"
          >
            <div
              className="h-full rounded-full bg-accent transition-[width] duration-300"
              style={{ width: `${counts.progress}%` }}
            />
          </div>
          <p className="mt-2 text-xs text-muted">
            Completed {counts.completed} · Downloading {counts.downloading} · Queued{' '}
            {counts.queued + counts.pending} · Failed {counts.failed}
            {counts.cancelled > 0 ? ` · Cancelled ${counts.cancelled}` : ''}
          </p>
          {retryRunning && batch.current && (
            <p className="mt-1 truncate text-xs text-muted">
              Current: <span className="text-foreground">{batch.current.title}</span>
            </p>
          )}
        </div>
      )}

      {loading ? (
        <p className="mt-4 text-sm text-muted" role="status">
          Loading undownloaded videos…
        </p>
      ) : itemsValue.length === 0 ? (
        <div className="mt-4 rounded-xl border border-dashed border-border p-5 text-center">
          <p className="text-sm font-medium text-foreground">Nothing here.</p>
          <p className="mt-1 text-[13px] text-muted">
            Downloads that fail in the Watchlist or from a video page will appear here
            automatically.
          </p>
        </div>
      ) : (
        <ul className="mt-4 divide-y divide-border">
          {itemsValue.map((item) => (
            <li key={item.id} className="flex gap-3 py-3 first:pt-1 last:pb-1">
              <div className="relative aspect-video w-28 shrink-0 overflow-hidden rounded-lg bg-surface-raised sm:w-32">
                {item.thumbnail ? (
                  <ThumbImage src={item.thumbnail} />
                ) : (
                  <span className="absolute inset-0 flex items-center justify-center text-[11px] text-muted">
                    No thumbnail
                  </span>
                )}
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                  <p className="min-w-0 truncate text-sm font-medium text-foreground">
                    {item.videoSlug ? (
                      <a
                        href={`/video/${item.videoSlug}`}
                        className="hover:text-accent hover:underline"
                      >
                        {item.title}
                      </a>
                    ) : (
                      item.title
                    )}
                  </p>
                  <span className="shrink-0 text-[11px] text-muted-light">
                    {item.attempts} attempt{item.attempts === 1 ? '' : 's'}
                  </span>
                </div>
                <p className="mt-0.5 line-clamp-2 text-[13px] text-muted">
                  {item.failureReason}
                </p>
                <p className="mt-1 text-[11px] text-muted-light">
                  Last failed {formatDate(item.lastFailedAt)} · expires{' '}
                  {formatDate(item.expiresAt)}
                </p>
                <div className="mt-2 flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    onClick={() => void retry([item.videoId])}
                    disabled={retrying || retryRunning}
                  >
                    Retry
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => void remove(item.videoId)}
                    disabled={removingId === item.videoId || retrying || retryRunning}
                  >
                    {removingId === item.videoId ? 'Removing…' : 'Remove'}
                  </Button>
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}

      {!loading && total > itemsValue.length && (
        <p className="mt-3 text-xs text-muted">
          Showing the {itemsValue.length} most recent of {total} undownloaded videos.
        </p>
      )}
    </div>
  );
}
