'use client';

/**
 * Settings -> VINOVO account connection.
 *
 * Each user connects THEIR OWN VINOVO account with their own API key. The
 * key is sent once to POST /api/vinovo/account, tested against VINOVO,
 * encrypted server-side, and never returned to the browser (only the
 * masked "••••a1b2" hint is ever shown). Connecting also imports the
 * account's VINOVO library into MegaTube.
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

interface ConnectResponse {
  ok: boolean;
  apiKeyHint?: string;
  import?: { imported: number; updated: number; seen: number; missingMarked: number };
  snapshot?: VinovoDashboardSnapshot;
  error?: string;
}

export function VinovoSettings() {
  const [data, setData] = useState<VinovoDashboardSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [apiKey, setApiKey] = useState('');
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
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
    const timer = setInterval(() => void load(), 15000);
    return () => {
      active = false;
      mounted.current = false;
      clearInterval(timer);
    };
  }, [load]);

  async function connect() {
    const key = apiKey.trim();
    if (!key || busy) return;
    setBusy('connect');
    setError(null);
    setNotice(null);
    try {
      const res = await fetch('/api/vinovo/account', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey: key }),
      });
      const json = (await res.json().catch(() => null)) as ConnectResponse | null;
      if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`);
      setApiKey('');
      if (json?.snapshot) setData(json.snapshot);
      else await load();
      const imp = json?.import;
      setNotice(
        imp
          ? `Connected. Imported ${imp.imported} new video${imp.imported === 1 ? '' : 's'} and refreshed ${imp.updated} from your VINOVO account.`
          : 'Connected to VINOVO.',
      );
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : 'Could not connect to VINOVO.');
    } finally {
      if (mounted.current) setBusy(null);
    }
  }

  async function act(name: string, path: string, init?: RequestInit) {
    setBusy(name);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(path, init);
      const json = await res.json().catch(() => null);
      if (!res.ok) throw new Error(typeof json?.error === 'string' ? json.error : `HTTP ${res.status}`);
      if (json?.snapshot) setData(json.snapshot as VinovoDashboardSnapshot);
      else await load();
      if (name === 'import') setNotice('Library synced from your VINOVO account.');
      if (name === 'test') setNotice('Connection OK — VINOVO accepted your saved key.');
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : 'Action failed.');
    } finally {
      if (mounted.current) setBusy(null);
    }
  }

  const account = data?.vinovoReported.account;
  const connected = Boolean(data?.connected);
  const videosInLibrary = data?.megatubeCalculated.counts.completed ?? 0;

  return (
    <div>
      <h2 id="vinovo-heading" className="text-[15px] font-semibold">VINOVO</h2>
      <p className="mt-1 text-[13px] leading-relaxed text-muted">
        Connect your own VINOVO account to stream, download and manage the videos
        in it. Your API key is encrypted on the server and only ever used for your
        account. Videos you already have on VINOVO will appear in your library.
      </p>

      {error && (
        <p role="alert" className="mt-3 rounded-xl bg-destructive/15 px-3 py-2 text-[13px] text-destructive">
          {error}
        </p>
      )}
      {notice && !error && (
        <p role="status" className="mt-3 rounded-xl bg-success/15 px-3 py-2 text-[13px] text-success">
          {notice}
        </p>
      )}

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <span
          className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium ${
            connected ? 'bg-success/15 text-success' : 'bg-warning/15 text-warning'
          }`}
        >
          <span aria-hidden className="h-2 w-2 rounded-full bg-current" />
          {!data ? 'Loading status…' : connected ? 'Connected' : 'Not connected'}
        </span>
        {connected && data?.apiKeyHint && (
          <span className="text-xs text-muted">
            Key saved {data.apiKeyHint}
            {data.connectedAt ? ` · since ${fmtTime(data.connectedAt)}` : ''}
          </span>
        )}
      </div>

      {connected && (
        <>
          <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
            <Stat label="Account email" value={account?.email ?? '—'} />
            <Stat label="Balance" value={account?.balance ?? '—'} />
            <Stat
              label="Storage used"
              value={account?.storageUsed ? formatBytes(Number(account.storageUsed)) ?? account.storageUsed : '—'}
            />
            <Stat label="Videos in library" value={data ? String(videosInLibrary) : '—'} />
          </div>
          <p className="mt-1.5 text-xs text-muted">
            Last checked: {fmtTime(account?.checkedAt ?? null)}
            {data?.lastImportAt
              ? ` · Last library sync: ${fmtTime(data.lastImportAt)} (${data.lastImportCount ?? 0} files seen)`
              : ''}
            {account?.error ? ` · Last error: ${account.error}` : ''}
          </p>

          <div className="mt-4 flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              disabled={busy !== null}
              onClick={() => void act('test', '/api/vinovo/account', { method: 'POST' })}
            >
              {busy === 'test' ? 'Testing…' : 'Test connection'}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={busy !== null}
              onClick={() =>
                void act('import', '/api/vinovo/actions', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ action: 'import' }),
                })
              }
            >
              {busy === 'import' ? 'Syncing…' : 'Sync library'}
            </Button>
            {confirmDisconnect ? (
              <>
                <Button
                  type="button"
                  size="sm"
                  disabled={busy !== null}
                  onClick={() => {
                    setConfirmDisconnect(false);
                    void act('disconnect', '/api/vinovo/account', { method: 'DELETE' });
                  }}
                >
                  Confirm disconnect
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={busy !== null}
                  onClick={() => setConfirmDisconnect(false)}
                >
                  Keep connected
                </Button>
              </>
            ) : (
              <Button
                type="button"
                size="sm"
                disabled={busy !== null}
                onClick={() => setConfirmDisconnect(true)}
              >
                Disconnect
              </Button>
            )}
          </div>
          {confirmDisconnect && (
            <p className="mt-2 text-xs text-muted">
              Disconnecting removes your saved key and hides VINOVO-only videos from
              your library. Your files on VINOVO and MEGA are not touched, and
              reconnecting restores the library.
            </p>
          )}
        </>
      )}

      <form
        className="mt-5"
        onSubmit={(e) => {
          e.preventDefault();
          void connect();
        }}
      >
        <label htmlFor="vinovo-api-key" className="block text-[13px] font-medium">
          {connected ? 'Replace API key' : 'VINOVO API key'}
        </label>
        <div className="mt-2 flex flex-wrap gap-2">
          <input
            id="vinovo-api-key"
            type="password"
            autoComplete="off"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder="Paste your VINOVO API key"
            className="min-w-0 flex-1 rounded-xl border border-border bg-surface-raised px-3 py-2 text-sm"
          />
          <Button type="submit" size="sm" variant="primary" disabled={busy !== null || !apiKey.trim()}>
            {busy === 'connect' ? 'Connecting…' : connected ? 'Update key' : 'Connect account'}
          </Button>
        </div>
        <p className="mt-1.5 text-xs text-muted">
          Find your key in your VINOVO account dashboard. The key is tested before it
          is saved, encrypted at rest, and never shown again.
        </p>
      </form>
    </div>
  );
}
