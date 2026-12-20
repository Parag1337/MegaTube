'use client';

/**
 * Global watcher for "Assign Random" thumbnail jobs.
 *
 * The dialog closes as soon as the server accepts the job; this watcher
 * (mounted in the app shell, so it survives navigation) polls the job
 * status and surfaces a non-blocking toast: pending → success (with a
 * router refresh so the new poster appears immediately) or failure
 * (previous thumbnail kept). The active job marker lives in
 * localStorage, so closing/reopening tabs or reloading mid-generation
 * resumes notifications instead of losing them.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';

const STORAGE_KEY = 'megatube:random-thumb-job';
export const RANDOM_THUMB_EVENT = 'megatube:random-thumb-started';

interface RandomJobMarker {
  videoId: number;
  jobId: number;
}

export function rememberRandomThumbnailJob(videoId: number, jobId: number): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ videoId, jobId }));
  } catch {
    // storage unavailable: completion toast is best-effort only
  }
  window.dispatchEvent(new Event(RANDOM_THUMB_EVENT));
}

function readMarker(): RandomJobMarker | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<RandomJobMarker>;
    if (
      Number.isInteger(parsed.videoId) && (parsed.videoId as number) > 0 &&
      Number.isInteger(parsed.jobId) && (parsed.jobId as number) > 0
    ) {
      return { videoId: parsed.videoId as number, jobId: parsed.jobId as number };
    }
    return null;
  } catch {
    return null;
  }
}

function clearMarker(): void {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
}

type ToastState =
  | { kind: 'pending'; message: string }
  | { kind: 'success'; message: string }
  | { kind: 'error'; message: string };

const POLL_MS = 3000;

export function RandomThumbnailWatcher() {
  const router = useRouter();
  const [toast, setToast] = useState<ToastState | null>(null);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const dismissRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeJobRef = useRef<number | null>(null);

  const stopPolling = useCallback(() => {
    if (intervalRef.current) {
      clearInterval(intervalRef.current);
      intervalRef.current = null;
    }
    activeJobRef.current = null;
  }, []);

  const showToast = useCallback((next: ToastState, dismissMs: number | null) => {
    setToast(next);
    if (dismissRef.current) clearTimeout(dismissRef.current);
    if (dismissMs !== null) {
      dismissRef.current = setTimeout(() => setToast(null), dismissMs);
    }
  }, []);

  const startPolling = useCallback(
    (marker: RandomJobMarker) => {
      if (activeJobRef.current === marker.jobId) return;
      stopPolling();
      activeJobRef.current = marker.jobId;
      showToast({ kind: 'pending', message: 'Generating random thumbnail…' }, null);

      const tick = async () => {
        try {
          const res = await fetch(
            `/api/videos/${marker.videoId}/thumbnail-random?jobId=${marker.jobId}`,
            { cache: 'no-store' },
          );
          if (res.status === 401) {
            clearMarker();
            stopPolling();
            setToast(null);
            return;
          }
          if (!res.ok) return; // transient: keep polling
          const data = (await res.json().catch(() => ({}))) as {
            status?: string;
            error?: string | null;
            jobId?: number;
          };
          if (data.status === 'completed') {
            clearMarker();
            stopPolling();
            showToast({ kind: 'success', message: 'Random thumbnail updated.' }, 5000);
            router.refresh();
          } else if (data.status === 'failed') {
            clearMarker();
            stopPolling();
            showToast(
              {
                kind: 'error',
                message:
                  typeof data.error === 'string' && data.error
                    ? data.error
                    : 'Random thumbnail generation failed. Your previous thumbnail was kept.',
              },
              8000,
            );
            router.refresh();
          } else if (data.status === 'none') {
            clearMarker();
            stopPolling();
            setToast(null);
          }
          // pending/generating: keep the pending toast and poll again.
        } catch {
          // transient network error: keep polling
        }
      };
      void tick();
      intervalRef.current = setInterval(() => void tick(), POLL_MS);
    },
    [router, showToast, stopPolling],
  );

  useEffect(() => {
    const check = () => {
      const marker = readMarker();
      if (marker) startPolling(marker);
    };
    check();
    window.addEventListener(RANDOM_THUMB_EVENT, check);
    return () => {
      window.removeEventListener(RANDOM_THUMB_EVENT, check);
      stopPolling();
      if (dismissRef.current) clearTimeout(dismissRef.current);
    };
  }, [startPolling, stopPolling]);

  if (!toast) return null;
  return (
    <div
      role={toast.kind === 'error' ? 'alert' : 'status'}
      className="fixed bottom-4 right-4 z-50 flex max-w-xs items-center gap-2 rounded-xl border border-border bg-surface px-3 py-2.5 text-[13px] text-foreground shadow-lg"
    >
      {toast.kind === 'pending' && (
        <span aria-hidden className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-accent" />
      )}
      <span className="flex-1">{toast.message}</span>
      {toast.kind !== 'pending' && (
        <button
          type="button"
          aria-label="Dismiss notification"
          onClick={() => setToast(null)}
          className="shrink-0 text-muted hover:text-foreground"
        >
          ×
        </button>
      )}
    </div>
  );
}
