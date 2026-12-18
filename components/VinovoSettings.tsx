'use client';

/**
 * Settings -> VINOVO migration dashboard.
 *
 * Two clearly separated groups:
 *  - "Reported by VINOVO": the stored /account/info snapshot (email,
 *    balance, storage used) plus when it was checked.
 *  - "Calculated by MegaTube": migration counts derived from the local
 *    mapping table, sync timestamps, and any active upload progress.
 * Nothing here is placeholder: values come from GET /api/vinovo and the
 * action endpoints; a missing snapshot renders as "Not checked yet".
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui';
import { formatBytes } from '@/components/format';
import type { VinovoDashboardSnapshot } from '@/lib/vinovo/types';

function fmtTime(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString();
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl bg-surface-raised px-3 py-2.5">
      <p className="text-[11px] uppercase tracking-wide text-muted">{label}</p>
      <p className="mt-0.5 text-[15px] font-semibold tabular-nums">{value}</p>
    </div>
  );
}

export function VinovoSettings() {
  const [data, setData] = useState<VinovoDashboardSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const mounted = useRef(true);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/vinovo', { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as VinovoDashboardSnapshot;
      if (mounted.current) {
        setData(json);
        setError(null);
      }
    } catch {
      if (mounted.current) setError('Could not load VINOVO status.');
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    let active = true;
    const run = async () => {
      try {
        const res = await fetch('/api/vinovo', { cache: 'no-store' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = (await res.json()) as VinovoDashboardSnapshot;
        if (!active) return;
        setData(json);
        setError(null);
      } catch {
        if (active) setError('Could not load VINOVO status.');
      }
    };
    void run();
    const timer = setInterval(() => void load(), 5000);
    return () => {
      active = false;
      mounted.current = false;
      clearInterval(timer);
    };
  }, [load]);

  const act = async (name: string, path: string, body?: unknown) => {
    setBusy(name);
    try {
      const res = await fetch(path, {
        method: 'POST',
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) throw new Error(typeof json?.error === 'string' ? json.error : `HTTP ${res.status}`);
      if (json?.snapshot) {
        setData(json.snapshot as VinovoDashboardSnapshot);
        setError(null);
      } else {
        await load();
      }
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : 'Action failed.');
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const account = data?.vinovoReported.account;
  const state = data?.megatubeCalculated.state;
  const counts = data?.megatubeCalculated.counts;
  const active = data?.megatubeCalculated.activeUploads ?? [];
  const discovered = counts?.discovered ?? 0;
  const uploaded = counts?.completed ?? 0;
  const percent = discovered > 0 ? Math.min(100, Math.round((uploaded / discovered) * 100)) : 0;
  const connected = Boolean(data?.configured && account && !account.error && account.checkedAt);

  return (
    <div>
      <h2 id="vinovo-heading" className="text-[15px] font-semibold">VINOVO Mirror</h2>
      <p className="mt-1 text-[13px] leading-relaxed text-muted">
        MEGA stays your permanent original storage. Videos are mirrored to VINOVO
        for playback; the home screen only shows videos with a verified VINOVO
        copy. Originals on MEGA are never deleted or modified.
      </p>

      {error && (
        <p role="alert" className="mt-3 rounded-xl bg-destructive/15 px-3 py-2 text-[13px] text-destructive">
          {error}
        </p>
      )}

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <span
          className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium ${
            connected ? 'bg-success/15 text-success' : 'bg-warning/15 text-warning'
          }`}
        >
          <span aria-hidden className="h-2 w-2 rounded-full bg-current" />
          {!data
            ? 'Loading status…'
            : data.configured
              ? connected
                ? 'Connected'
                : 'Configured — not checked yet'
              : 'Not configured on this server'}
        </span>
        <span className="text-xs text-muted">
          {state?.paused ? 'Migration paused' : 'Migration running'}
        </span>
      </div>

      <h3 className="mt-5 text-[13px] font-semibold">Reported by VINOVO</h3>
      <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3">
        <Stat label="Account email" value={account?.email ?? 'Not checked yet'} />
        <Stat label="Balance" value={account?.balance ?? '—'} />
        <Stat
          label="Storage used"
          value={account?.storageUsed ? formatBytes(Number(account.storageUsed)) ?? account.storageUsed : '—'}
        />
      </div>
      <p className="mt-1.5 text-xs text-muted">
        Last checked: {fmtTime(account?.checkedAt ?? null)}
        {account?.error ? ` · Last error: ${account.error}` : ''}
      </p>

      <h3 className="mt-5 text-[13px] font-semibold">Calculated by MegaTube</h3>
      <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Stat label="MEGA videos discovered" value={data ? String(discovered) : '—'} />
        <Stat label="Uploaded to VINOVO" value={data ? String(uploaded) : '—'} />
        <Stat label="Pending" value={data ? String(counts?.pending ?? 0) : '—'} />
        <Stat label="Failed" value={data ? String(counts?.failed ?? 0) : '—'} />
        <Stat label="Needs retry" value={data ? String(counts?.retry ?? 0) : '—'} />
        <Stat label="Uploading / processing" value={data ? `${counts?.uploading ?? 0} / ${counts?.processing ?? 0}` : '—'} />
        <Stat label="Missing on VINOVO" value={data ? String(counts?.missing ?? 0) : '—'} />
        <Stat label="Not uploaded yet" value={data ? String(counts?.notUploaded ?? 0) : '—'} />
      </div>

      {data && discovered > 0 && (
        <div className="mt-4">
          <div className="flex items-baseline justify-between text-xs text-muted">
            <span>Migration progress</span>
            <span className="tabular-nums">{uploaded} of {discovered} ({percent}%)</span>
          </div>
          <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-surface-raised" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
            <div className="h-full rounded-full bg-accent transition-all" style={{ width: `${percent}%` }} />
          </div>
        </div>
      )}

      {active.length > 0 && (
        <ul className="mt-4 space-y-2">
          {active.map((a) => (
            <li key={a.videoId} className="rounded-xl bg-surface-raised px-3 py-2.5 text-[13px]">
              <span className="font-medium">{a.title}</span>{' '}
              <span className="text-muted">
                — {a.status} · attempt {a.uploadAttempts}/{a.maxAttempts}
                {a.percent !== null ? ` · ${a.percent}%` : ''}
              </span>
              {a.lastError && <span className="block text-xs text-destructive">{a.lastError}</span>}
            </li>
          ))}
        </ul>
      )}

      <p className="mt-3 text-xs text-muted">
        Last MEGA scan: {fmtTime(state?.lastScanAt ?? null)} · Last sync: {fmtTime(state?.lastSyncAt ?? null)}
        {state?.lastError ? ` · Last error: ${state.lastError}` : ''}
      </p>

      <div className="mt-4 flex flex-wrap gap-2">
        <Button type="button" size="sm" disabled={busy !== null} onClick={() => void act('account', '/api/vinovo/account')}>
          {busy === 'account' ? 'Testing…' : 'Test connection'}
        </Button>
        <Button type="button" size="sm" disabled={busy !== null} onClick={() => void act('account', '/api/vinovo/account')}>
          Refresh account info
        </Button>
        <Button type="button" size="sm" disabled={busy !== null} onClick={() => void act('scan', '/api/vinovo/actions', { action: 'scan' })}>
          {busy === 'scan' ? 'Scanning…' : 'Scan MEGA library'}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="primary"
          disabled={busy !== null || !state?.paused}
          onClick={() => void act('start', '/api/vinovo/actions', { action: 'start' })}
        >
          Start migration
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={busy !== null || state?.paused}
          onClick={() => void act('pause', '/api/vinovo/actions', { action: 'pause' })}
        >
          Pause migration
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={busy !== null || !state?.paused}
          onClick={() => void act('resume', '/api/vinovo/actions', { action: 'resume' })}
        >
          Resume migration
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={busy !== null || !counts || counts.failed + counts.retry === 0}
          onClick={() => void act('retry', '/api/vinovo/actions', { action: 'retry' })}
        >
          Retry failed uploads
        </Button>
      </div>
    </div>
  );
}
