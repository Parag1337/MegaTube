'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

interface PreviewStats {
  totalVideos: number;
  completedPreviews: number;
  missingPreviews: number;
  pending: number;
  queued: number;
  generating: number;
  failed: number;
  unsupported: number;
  completedJobs: number;
  previewBytes: number;
  cacheBytes: number;
  cacheMaxBytes: number;
  oldestPendingAgeMs: number | null;
  currentGenerationVersion: string;
  supersededFailed: number;
  autoGenerate: boolean;
  paused: boolean;
  current: {
    jobId: number;
    videoId: number;
    title: string;
    stage: string | null;
    startedAt: string | null;
  } | null;
  active: Array<{
    jobId: number;
    videoId: number;
    title: string;
    thumbnail: string;
    stage: string | null;
    progressPercent: number | null;
    bytesDone: string | null;
    bytesTotal: string | null;
    startedAt: string | null;
    attempts: number;
  }>;
}

interface FailureItem {
  jobId: number;
  videoId: number;
  title: string;
  thumbnail: string;
  status: string;
  stage: string | null;
  errorCode: string | null;
  lastError: string | null;
  attempts: number;
  completedAt: string | null;
  queuedAt: string;
}

interface JobListItem {
  jobId: number;
  videoId: number;
  title: string;
  thumbnail: string;
  status: string;
  stage: string | null;
  attempts: number;
  errorCode: string | null;
  lastError: string | null;
  queuedAt: string;
  completedAt: string | null;
  updatedAt: string;
}

const STAGE_LABELS: Record<string, string> = {
  claimed: 'Queued',
  acquiring: 'Downloading from MEGA',
  'probing-duration': 'Analysing video',
  'scene-selection': 'Selecting representative scenes',
  timeline: 'Generating timeline',
  encoding: 'Encoding preview',
  publishing: 'Saving and verifying preview',
};

function stageLabel(stage: string | null): string {
  if (!stage) return 'Queued';
  return STAGE_LABELS[stage] ?? stage;
}

function formatElapsed(startedAt: string | null): string {
  if (!startedAt) return '—';
  const ms = Math.max(0, Date.now() - Date.parse(startedAt));
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

function formatWhen(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d.toLocaleString() : '—';
}

const POLL_MS = 5000;

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  const mb = bytes / (1024 * 1024);
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

function formatAge(ms: number | null): string {
  if (ms === null) return '—';
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'less than a minute';
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/**
 * Phase 5.1: "Video Preview Management" settings section.
 *
 * Every number comes from the server's live library/disk scan. Actions only
 * enqueue durable jobs; the single bounded worker does the actual work, so
 * pressing these buttons can never start hundreds of ffmpeg processes.
 */
export function PreviewManagement({ hideHeader = false }: { hideHeader?: boolean } = {}) {
  const [stats, setStats] = useState<PreviewStats | null>(null);
  const [failures, setFailures] = useState<FailureItem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState(false);
  const [deleteStarted, setDeleteStarted] = useState(false);
  const [deleteProgress, setDeleteProgress] = useState<string | null>(null);
  const [pollTick, setPollTick] = useState(0);
  const [speeds, setSpeeds] = useState<Map<number, number>>(new Map());
  const mountedRef = useRef(true);
  // Previous poll's byte counters, for download-speed derivation between
  // successive polls (bytes delta / elapsed). Labelled as an estimate.
  const speedRef = useRef(new Map<number, { bytes: number; at: number }>());

  const heading = (
    <h2 id="preview-heading" className={hideHeader ? 'sr-only' : 'text-[15px] font-semibold'}>
      Fix Previews
    </h2>
  );

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/preview/admin/stats', { cache: 'no-store' });
      if (!res.ok) {
        if (mountedRef.current) setError('Preview statistics are unavailable.');
        return;
      }
      const data = (await res.json()) as { stats: PreviewStats; failures: FailureItem[] };
      if (!mountedRef.current) return;
      // Derive per-job download speeds from byte-counter deltas since the
      // previous poll (smoothed), for display as labelled estimates.
      const now = Date.now();
      const nextSpeeds = new Map<number, number>();
      const seen = new Set<number>();
      for (const a of data.stats.active ?? []) {
        seen.add(a.jobId);
        const bytes = a.bytesDone ? Number(a.bytesDone) : null;
        const prev = speedRef.current.get(a.jobId);
        if (bytes !== null && prev && bytes >= prev.bytes && now > prev.at) {
          const inst = (bytes - prev.bytes) / ((now - prev.at) / 1000);
          if (inst > 0) nextSpeeds.set(a.jobId, inst);
        }
        speedRef.current.set(a.jobId, { bytes: bytes ?? prev?.bytes ?? 0, at: now });
      }
      for (const id of [...speedRef.current.keys()]) {
        if (!seen.has(id)) speedRef.current.delete(id);
      }
      setSpeeds(nextSpeeds);
      setStats(data.stats);
      setFailures(data.failures ?? []);
      setPollTick((t) => t + 1);
      setError(null);
    } catch {
      if (mountedRef.current) setError('Preview statistics are unavailable.');
    }
  }, []);

  const deleteAllPreviews = useCallback(async () => {
    setDeleteStarted(true);
    setDeleteProgress('Deleting previews…');
    try {
      const res = await fetch('/api/preview/admin/delete-all', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        setDeleteStarted(false);
        setDeleteProgress(null);
        setNotice(typeof data.error === 'string' ? data.error : 'Failed to delete previews.');
        return false;
      }
      // The route finishes the deletion before responding, so this result is
      // the complete, accurate outcome rather than an optimistic estimate.
      const result = data.result as Record<string, unknown> | undefined;
      const filesDeleted = (result?.filesDeleted as number) ?? 0;
      const bytesFreed = (result?.bytesFreed as number) ?? 0;
      const jobsDeleted = (result?.jobsDeleted as number) ?? 0;
      const skippedActiveVideos = (result?.skippedActiveVideos as number) ?? 0;
      setNotice(
        `Deleted ${filesDeleted} preview artifact(s) (${formatBytes(bytesFreed)}), ` +
          `removed ${jobsDeleted} queue record(s).` +
          (skippedActiveVideos > 0
            ? ` Skipped ${skippedActiveVideos} video(s) that are currently generating or being viewed.`
            : '') +
          ' Previews will regenerate on next sync or when you press Generate.',
      );
      setDeleteProgress(null);
      setDeleteStarted(false);
      setDeleteDialogOpen(false);
      setDeleteConfirm(false);
      await load();
      return true;
    } catch {
      setDeleteStarted(false);
      setDeleteProgress(null);
      setNotice('Action failed.');
      return false;
    }
  }, [load]);

  const action = useCallback(
    async (name: string, run: () => Promise<Response>) => {
      setBusy(name);
      setNotice(null);
      try {
        const res = await run();
        const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (!res.ok) {
          setNotice(typeof data.error === 'string' ? data.error : 'Action failed.');
          return false;
        }
        if (name === 'generate' || name === 'reconcile') {
          const r = (data.result ?? {}) as Record<string, number>;
          setNotice(
            `Queued ${r.enqueued ?? 0} job(s). ${r.skippedComplete ?? 0} preview(s) already complete, ` +
              `${r.alreadyQueued ?? 0} already in the queue` +
              `${r.skippedFailed ? `, ${r.skippedFailed} skipped (unsupported or unavailable)` : ''}.`,
          );
        } else if (name === 'retry') {
          const r = (data.result ?? {}) as Record<string, number>;
          setNotice(`Re-queued ${r.retried ?? 0} job(s).`);
        } else {
          setNotice('Saved.');
        }
        await load();
        return true;
      } catch {
        setNotice('Action failed.');
        return false;
      } finally {
        if (mountedRef.current) setBusy(null);
      }
    },
    [load],
  );

  const toggleAutoGenerate = useCallback(
    (next: boolean) => {
      void (async () => {
        const ok = await action('settings', () =>
          fetch('/api/preview/admin/settings', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ autoGenerate: next }),
          }),
        );
        // The stats endpoint is intentionally cached for a few seconds, so
        // its response may still hold the pre-toggle preference. Reflect the
        // successful PATCH immediately instead of letting that stale value
        // snap the checkbox back.
        if (ok && mountedRef.current) {
          setStats((prev) => (prev ? { ...prev, autoGenerate: next } : prev));
        }
      })();
    },
    [action],
  );

  const togglePaused = useCallback(
    (next: boolean) => {
      void (async () => {
        const ok = await action('settings', () =>
          fetch('/api/preview/admin/settings', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ paused: next }),
          }),
        );
        if (ok && mountedRef.current) {
          setStats((prev) => (prev ? { ...prev, paused: next } : prev));
        }
      })();
    },
    [action],
  );

  useEffect(() => {
    mountedRef.current = true;
    // Deferred a tick so the first fetch never synchronously setState during
    // the effect body (React 19 lint rule), then refresh on an interval.
    const initial = setTimeout(() => void load(), 0);
    const timer = setInterval(() => void load(), POLL_MS);
    return () => {
      mountedRef.current = false;
      clearTimeout(initial);
      clearInterval(timer);
    };
  }, [load]);

  if (error) {
    return (
      <section id="fix-previews" aria-labelledby="preview-heading" className="rounded-2xl border border-border bg-surface p-5 sm:p-6">
        {heading}
        <p className="mt-1 text-[13px] text-muted">{error}</p>
      </section>
    );
  }

  if (!stats) {
    return (
      <section id="fix-previews" aria-labelledby="preview-heading" className="rounded-2xl border border-border bg-surface p-5 sm:p-6">
        {heading}
        <p className="mt-1 text-[13px] text-muted">Loading preview statistics…</p>
      </section>
    );
  }

  const progress =
    stats.totalVideos > 0 ? Math.min(100, (stats.completedPreviews / stats.totalVideos) * 100) : 0;

  return (
    <section id="fix-previews" aria-labelledby="preview-heading" className="rounded-2xl border border-border bg-surface p-5 sm:p-6">
      {heading}
      {!hideHeader && (
        <p className="mt-1 text-[13px] text-muted">
          Find missing, invalid, or outdated previews and generate them in the
          background, one at a time, even after you leave Settings.
        </p>
      )}

      <div className="mt-4">
        <div className="flex items-baseline justify-between text-[13px]">
          <span className="font-medium text-foreground">
            {stats.completedPreviews} of {stats.totalVideos} previews ready
          </span>
          <span className="tabular-nums text-muted">{progress.toFixed(0)}%</span>
        </div>
        <div
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={stats.totalVideos}
          aria-valuenow={stats.completedPreviews}
          aria-label="Preview generation progress"
          className="mt-2 h-2 w-full overflow-hidden rounded-full bg-surface-raised"
        >
          <div className="h-full rounded-full bg-accent transition-[width] duration-500" style={{ width: `${progress}%` }} />
        </div>
      </div>

      <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-2 text-[13px] sm:grid-cols-3">
        <Stat label="Completed" value={stats.completedPreviews} />
        <Stat label="Missing" value={stats.missingPreviews} />
        <Stat label="Pending" value={stats.pending} />
        <Stat label="Queued" value={stats.queued} />
        <Stat label="Generating" value={stats.generating} />
        <Stat label="Failed (current)" value={stats.failed} />
        <Stat label="Superseded failures" value={stats.supersededFailed} />
        <Stat label="Unsupported" value={stats.unsupported} />
        <Stat label="Preview storage" value={formatBytes(stats.previewBytes)} />
        <Stat label="Cache usage" value={`${formatBytes(stats.cacheBytes)} / ${formatBytes(stats.cacheMaxBytes)}`} />
      </dl>

      <p className="mt-3 text-[12px] text-muted">
        Oldest queued job: {formatAge(stats.oldestPendingAgeMs)}.
      </p>

      <div className="mt-4">
        <h3 className="text-[13px] font-semibold text-foreground">Currently generating</h3>
        {stats.active.length === 0 ? (
          <p className="mt-1 text-[12px] text-muted">Nothing is generating right now.</p>
        ) : (
          <ul className="mt-2 space-y-3">
            {stats.active.map((a) => {
              const speed = speeds.get(a.jobId) ?? null;
              const doneBytes = a.bytesDone ? Number(a.bytesDone) : null;
              const totalBytes = a.bytesTotal ? Number(a.bytesTotal) : null;
              const etaSec =
                speed && speed > 0 && doneBytes !== null && totalBytes !== null && totalBytes > doneBytes
                  ? Math.round((totalBytes - doneBytes) / speed)
                  : null;
              return (
                <li key={a.jobId} className="flex gap-3 rounded-xl bg-surface-raised p-3">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={a.thumbnail}
                    alt=""
                    className="h-12 w-20 shrink-0 rounded-lg object-cover"
                    loading="lazy"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[13px] font-medium text-foreground">
                      {a.title} <span className="text-muted">#{a.videoId}</span>
                    </p>
                    <p className="mt-0.5 text-[12px] text-muted">
                      {stageLabel(a.stage)}
                      {a.progressPercent !== null ? ` · ${Math.round(a.progressPercent)}%` : ''}
                      {doneBytes !== null
                        ? ` · ${formatBytes(doneBytes)}${totalBytes !== null ? ` / ${formatBytes(totalBytes)}` : ''}`
                        : ''}
                      {speed ? ` · ~${formatBytes(speed)}/s` : ''}
                      {` · elapsed ${formatElapsed(a.startedAt)}`}
                      {etaSec !== null ? ` · ~${etaSec}s remaining (estimate)` : ''}
                    </p>
                    <div
                      role="progressbar"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={a.progressPercent ?? undefined}
                      aria-label={`${stageLabel(a.stage)} progress`}
                      className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-surface-overlay"
                    >
                      {a.progressPercent !== null ? (
                        <div
                          className="h-full rounded-full bg-accent transition-[width] duration-700"
                          style={{ width: `${Math.min(100, Math.max(0, a.progressPercent))}%` }}
                        />
                      ) : (
                        <div className="h-full w-full animate-pulse rounded-full bg-accent/50" />
                      )}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="mt-4 flex flex-wrap gap-2">
        <button
          type="button"
          disabled={busy !== null}
          onClick={() => void action('generate', () => fetch('/api/preview/admin/generate', { method: 'POST' }))}
          className="inline-flex h-9 items-center rounded-full bg-accent px-4 text-sm font-medium text-white transition-colors hover:opacity-90 disabled:opacity-50"
        >
          {busy === 'generate' ? 'Queueing…' : 'Generate Missing Previews'}
        </button>
        <button
          type="button"
          disabled={busy !== null}
          onClick={() => void action('reconcile', () => fetch('/api/preview/admin/reconcile', { method: 'POST' }))}
          className="inline-flex h-9 items-center rounded-full bg-surface-raised px-4 text-sm font-medium text-foreground hover:bg-surface-overlay disabled:opacity-50"
        >
          {busy === 'reconcile' ? 'Reconciling…' : 'Reconcile previews'}
        </button>
        <button
          type="button"
          disabled={busy !== null || stats.failed === 0}
          onClick={() => void action('retry', () => fetch('/api/preview/admin/retry', { method: 'POST', body: '{}' }))}
          className="inline-flex h-9 items-center rounded-full bg-surface-raised px-4 text-sm font-medium text-foreground hover:bg-surface-overlay disabled:opacity-50"
        >
          Retry failed
        </button>
        <button
          type="button"
          disabled={busy !== null || (stats.failed === 0 && stats.unsupported === 0)}
          onClick={() =>
            void action('retry', () =>
              fetch('/api/preview/admin/retry', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ includeUnsupported: true }),
              }),
            )
          }
          className="inline-flex h-9 items-center rounded-full bg-surface-raised px-4 text-sm font-medium text-foreground hover:bg-surface-overlay disabled:opacity-50"
        >
          Retry unsupported
        </button>
        <button
          type="button"
          disabled={busy !== null}
          onClick={() => togglePaused(!stats.paused)}
          className="inline-flex h-9 items-center rounded-full bg-surface-raised px-4 text-sm font-medium text-foreground hover:bg-surface-overlay disabled:opacity-50"
        >
          {stats.paused ? 'Resume generation' : 'Pause generation'}
        </button>
        <button
          type="button"
          disabled={busy !== null}
          onClick={() => { setDeleteDialogOpen(true); setDeleteConfirm(false); setDeleteStarted(false); setDeleteProgress(null); }}
          className="inline-flex h-9 items-center rounded-full bg-red-600 px-4 text-sm font-medium text-white transition-colors hover:bg-red-700 disabled:opacity-50"
        >
          Delete All Previews
        </button>
      </div>

      <p className="mt-2 text-[12px] text-muted">
        Pausing stops new jobs from starting; a job already running is allowed to finish.
      </p>

      <label className="mt-4 flex items-start gap-2 text-[13px]">
        <input
          type="checkbox"
          checked={stats.autoGenerate}
          disabled={busy !== null}
          onChange={(e) => toggleAutoGenerate(e.target.checked)}
          className="mt-0.5 h-4 w-4 accent-[var(--accent)]"
        />
        <span>
          <span className="font-medium text-foreground">Automatically generate previews during video sync</span>
          <span className="block text-muted">
            When disabled, sync still works normally and the manual action above stays available.
          </span>
        </span>
      </label>

      {notice && (
        <p role="status" className="mt-3 rounded-lg bg-surface-raised px-3 py-2 text-[12px] text-foreground">
          {notice}
        </p>
      )}

      <PreviewJobsBrowser refreshKey={pollTick} onChanged={() => void load()} />

      {failures.length > 0 && (
        <details className="mt-4">
          <summary className="cursor-pointer text-[13px] font-medium text-foreground">
            Failed and unsupported previews ({failures.length})
          </summary>
          <ul className="mt-2 space-y-2 text-[12px] text-muted">
            {failures.map((f) => (
              <li key={f.jobId} className="flex items-center gap-2">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={f.thumbnail} alt="" className="h-8 w-14 shrink-0 rounded object-cover" loading="lazy" />
                <span className="min-w-0 flex-1">
                  <span className="font-medium text-foreground">{f.title}</span>{' '}
                  <span>#{f.videoId}</span> <span>{f.status}</span>
                  {f.stage ? <span>· {stageLabel(f.stage)}</span> : null}
                  <span> · {f.errorCode ?? 'unknown'}</span>
                  <span> · attempts {f.attempts}</span>
                  <span className="block truncate">{f.lastError ?? 'No reason recorded.'}</span>
                </span>
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() =>
                    void action('retry', () =>
                      fetch('/api/preview/admin/retry', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ jobIds: [f.jobId], includeUnsupported: true }),
                      }),
                    )
                  }
                  className="inline-flex h-7 shrink-0 items-center rounded-full bg-surface-raised px-3 text-[12px] font-medium text-foreground hover:bg-surface-overlay disabled:opacity-50"
                >
                  Retry
                </button>
              </li>
            ))}
          </ul>
        </details>
      )}

      {/* Delete All Previews Confirmation Dialog */}
      {deleteDialogOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" role="dialog" aria-modal="true" aria-labelledby="delete-dialog-title">
          <div className="bg-surface rounded-2xl p-6 w-full max-w-md mx-4">
            <h3 id="delete-dialog-title" className="text-lg font-semibold text-foreground mb-4">
              Delete All Previews?
            </h3>
            {!deleteStarted ? (
              <div className="space-y-4">
                <p className="text-sm text-muted">
                  This will permanently delete all generated preview clips, timeline spritesheets,
                  timeline VTT assets, and preview sidecar metadata for your entire video library.
                </p>
                <ul className="space-y-2 text-sm text-muted">
                  <li>✓ Preview clips (MP4) will be deleted</li>
                  <li>✓ Timeline spritesheets (JPG) will be deleted</li>
                  <li>✓ Timeline VTT assets will be deleted</li>
                  <li>✓ Preview sidecar metadata (JSON) will be deleted</li>
                  <li>✗ Original MEGA videos will NOT be deleted</li>
                  <li>✗ Video library records will NOT be deleted</li>
                  <li>✗ Linked MEGA accounts will NOT be affected</li>
                </ul>
                <p className="text-sm text-muted">
                  Preview generation will need to run again to recreate them. This can be done
                  manually via <strong>Generate Missing Previews</strong> or automatically on the
                  next video sync (if auto-generate is enabled).
                </p>
                <div className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    id="delete-confirm-checkbox"
                    onChange={(e) => setDeleteConfirm(e.target.checked)}
                    className="h-4 w-4 accent-[var(--accent)]"
                  />
                  <label htmlFor="delete-confirm-checkbox" className="text-sm text-muted cursor-pointer">
                    I understand this action cannot be undone
                  </label>
                </div>
                <div className="mt-6 flex gap-2">
                  <button
                    type="button"
                    onClick={() => { setDeleteDialogOpen(false); setDeleteConfirm(false); setDeleteStarted(false); setDeleteProgress(null); }}
                    className="flex-1 h-9 items-center rounded-full bg-surface-raised px-4 text-sm font-medium text-foreground hover:bg-surface-overlay"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={!deleteConfirm || deleteStarted}
                    onClick={() => void deleteAllPreviews()}
                    className="flex-1 h-9 items-center rounded-full bg-red-600 px-4 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-50"
                  >
                    Delete All Previews
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-4">
                <p className="text-sm text-muted">
                  {deleteProgress || 'Deleting all previews…'}
                </p>
                <div className="h-2 bg-surface-raised rounded-full overflow-hidden">
                  <div className="h-full bg-red-600 animate-pulse" style={{ width: '100%' }} />
                </div>
                <p className="text-xs text-muted">
                  Keep this tab open until the deletion finishes. Deleting a large library can
                  take a while.
                </p>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

type JobsTab = 'pending' | 'completed' | 'failed';

const JOBS_TABS: Array<{ id: JobsTab; label: string }> = [
  { id: 'pending', label: 'Pending queue' },
  { id: 'completed', label: 'Completed previews' },
  { id: 'failed', label: 'Failed previews' },
];

/**
 * Searchable, paginated job lists (pending queue / completed / failed)
 * backed by GET /api/preview/admin/jobs. Refreshes on the parent's poll
 * tick so running jobs visibly advance without a manual reload.
 */
function PreviewJobsBrowser({ refreshKey, onChanged }: { refreshKey: number; onChanged: () => void }) {
  const [tab, setTab] = useState<JobsTab>('pending');
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [page, setPage] = useState(1);
  const [items, setItems] = useState<JobListItem[]>([]);
  const [total, setTotal] = useState(0);
  const [playingId, setPlayingId] = useState<number | null>(null);
  const [retryBusy, setRetryBusy] = useState<number | null>(null);
  const pageSize = 10;

  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedQuery(query.trim());
      setPage(1);
    }, 300);
    return () => clearTimeout(t);
  }, [query]);

  useEffect(() => {
    let cancelled = false;
    const params = new URLSearchParams({ status: tab, page: String(page), pageSize: String(pageSize) });
    if (debouncedQuery) params.set('q', debouncedQuery);
    fetch(`/api/preview/admin/jobs?${params.toString()}`, { cache: 'no-store' })
      .then(async (res) => {
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as { result?: { total: number; items: JobListItem[] } };
        if (cancelled || !data.result) return;
        setItems(data.result.items);
        setTotal(data.result.total);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [tab, page, debouncedQuery, refreshKey]);

  const retryOne = useCallback(
    async (jobId: number) => {
      setRetryBusy(jobId);
      try {
        await fetch('/api/preview/admin/retry', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jobIds: [jobId], includeUnsupported: true }),
        });
        onChanged();
      } catch {
        // surfaced by the parent poll's error state on next load
      } finally {
        setRetryBusy(null);
      }
    },
    [onChanged],
  );

  const pages = Math.max(1, Math.ceil(total / pageSize));

  return (
    <div className="mt-5">
      <div className="flex flex-wrap items-center gap-2">
        {JOBS_TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => {
              setTab(t.id);
              setPage(1);
            }}
            aria-pressed={tab === t.id}
            className={`inline-flex h-8 items-center rounded-full px-3 text-[12px] font-medium ${
              tab === t.id
                ? 'bg-accent text-white'
                : 'bg-surface-raised text-foreground hover:bg-surface-overlay'
            }`}
          >
            {t.label}
          </button>
        ))}
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search titles…"
          aria-label="Search preview jobs by title"
          className="ml-auto h-8 w-48 rounded-full border border-border bg-surface px-3 text-[12px] text-foreground"
        />
      </div>

      {items.length === 0 ? (
        <p className="mt-3 text-[12px] text-muted">No jobs in this view.</p>
      ) : (
        <ul className="mt-3 space-y-2">
          {items.map((item, i) => (
            <li key={item.jobId} className="flex items-center gap-3 rounded-xl bg-surface-raised p-2.5">
              {tab === 'pending' ? (
                <span className="w-6 shrink-0 text-center text-[12px] font-medium tabular-nums text-muted">
                  {(page - 1) * pageSize + i + 1}
                </span>
              ) : null}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={item.thumbnail} alt="" className="h-9 w-16 shrink-0 rounded-md object-cover" loading="lazy" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] font-medium text-foreground">
                  {item.title} <span className="text-muted">#{item.videoId}</span>
                </span>
                <span className="block text-[12px] text-muted">
                  {item.status}
                  {item.stage ? ` · ${stageLabel(item.stage)}` : ''}
                  {` · attempts ${item.attempts} · ${formatWhen(item.completedAt ?? item.updatedAt)}`}
                  {item.errorCode ? ` · ${item.errorCode}` : ''}
                </span>
                {item.lastError ? <span className="block truncate text-[12px] text-muted">{item.lastError}</span> : null}
              </span>
              {tab === 'completed' ? (
                <button
                  type="button"
                  onClick={() => setPlayingId(item.videoId)}
                  className="inline-flex h-7 shrink-0 items-center rounded-full bg-surface-overlay px-3 text-[12px] font-medium text-foreground hover:opacity-90"
                >
                  Play preview
                </button>
              ) : null}
              {tab === 'failed' ? (
                <button
                  type="button"
                  disabled={retryBusy === item.jobId}
                  onClick={() => void retryOne(item.jobId)}
                  className="inline-flex h-7 shrink-0 items-center rounded-full bg-surface-overlay px-3 text-[12px] font-medium text-foreground hover:opacity-90 disabled:opacity-50"
                >
                  {retryBusy === item.jobId ? 'Retrying…' : 'Retry'}
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      <div className="mt-3 flex items-center gap-2 text-[12px] text-muted">
        <button
          type="button"
          disabled={page <= 1}
          onClick={() => setPage((p) => Math.max(1, p - 1))}
          className="inline-flex h-7 items-center rounded-full bg-surface-raised px-3 font-medium text-foreground disabled:opacity-50"
        >
          Previous
        </button>
        <span>
          Page {page} of {pages} ({total} job{total === 1 ? '' : 's'})
        </span>
        <button
          type="button"
          disabled={page >= pages}
          onClick={() => setPage((p) => Math.min(pages, p + 1))}
          className="inline-flex h-7 items-center rounded-full bg-surface-raised px-3 font-medium text-foreground disabled:opacity-50"
        >
          Next
        </button>
      </div>

      {playingId !== null && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60"
          role="dialog"
          aria-modal="true"
          aria-label="Preview playback"
          onClick={() => setPlayingId(null)}
        >
          <div className="w-full max-w-2xl px-4" onClick={(e) => e.stopPropagation()}>
            <video
              src={`/api/preview/${playingId}`}
              controls
              autoPlay
              muted
              loop
              playsInline
              className="w-full rounded-2xl bg-black"
            />
            <button
              type="button"
              onClick={() => setPlayingId(null)}
              className="mt-3 inline-flex h-8 items-center rounded-full bg-surface-raised px-4 text-[12px] font-medium text-foreground"
            >
              Close preview
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: number | string }) {
  return (
    <div>
      <dt className="text-muted">{label}</dt>
      <dd className="font-medium tabular-nums text-foreground">{value}</dd>
    </div>
  );
}
