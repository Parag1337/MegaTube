'use client';

/**
 * Delete confirmation dialog: nothing destructive happens before the user
 * confirms. Two clearly separated actions:
 *  - "Remove from library" (default): hides the video in MegaTube only.
 *    The MEGA original and the VINOVO copy are untouched.
 *  - "Delete everywhere": explicit two-step confirmation; permanently
 *    deletes the MEGA original (for MEGA-sourced videos) and removes the
 *    MegaTube record. VINOVO offers no file-delete API, so a VINOVO copy
 *    cannot be deleted through MegaTube - the dialog says so plainly.
 */

import { useEffect, useState } from 'react';

interface VideoDeleteDialogProps {
  videoId: number;
  videoTitle: string;
  open: boolean;
  onClose: () => void;
  onDeleted: () => void;
}

export function VideoDeleteDialog({
  videoId,
  videoTitle,
  open,
  onClose,
  onDeleted,
}: VideoDeleteDialogProps) {
  const [deleting, setDeleting] = useState(false);
  const [confirmingEverywhere, setConfirmingEverywhere] = useState(false);
  const [error, setError] = useState('');
  const [prevOpen, setPrevOpen] = useState(open);

  // Fresh state on every open (render-time adjustment, no effect cascade).
  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) {
      setError('');
      setDeleting(false);
      setConfirmingEverywhere(false);
    }
  }

  // Escape closes without changing anything.
  useEffect(() => {
    if (!open) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose();
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  /** Remove from the MegaTube library only; files on MEGA/VINOVO stay. */
  async function removeFromLibrary() {
    if (deleting) return;
    setDeleting(true);
    setError('');
    try {
      const res = await fetch(`/api/videos/${videoId}/hide`, { method: 'POST' });
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) {
        throw new Error(data?.error || 'Could not remove the video from your library.');
      }
      onDeleted();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove the video from your library.');
    } finally {
      setDeleting(false);
    }
  }

  /** Permanent: MEGA original (when tracked) + MegaTube record. */
  async function confirmDeleteEverywhere() {
    if (deleting) return;
    setDeleting(true);
    setError('');
    try {
      const res = await fetch(`/api/videos/${videoId}`, { method: 'DELETE' });
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) {
        throw new Error(data?.error || 'Could not delete the video.');
      }
      onDeleted();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete the video.');
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-4 sm:items-center"
      onClick={() => {
        if (!deleting) onClose();
      }}
      role="presentation"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="delete-video-title"
        aria-describedby="delete-video-desc"
        className="w-full max-w-md rounded-3xl border border-destructive/40 bg-surface-raised p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="delete-video-title" className="text-lg font-bold tracking-tight text-destructive">
          Remove this video?
        </h2>
        <p id="delete-video-desc" className="mt-2 text-sm leading-relaxed text-muted">
          <span className="font-medium text-foreground">{videoTitle}</span>
        </p>
        <p className="mt-2 text-sm leading-relaxed text-muted">
          <span className="font-medium text-foreground">Remove from library</span> hides it in
          MegaTube only. Your files on MEGA and VINOVO are not touched.
        </p>
        <p className="mt-2 text-sm leading-relaxed text-muted">
          <span className="font-medium text-foreground">Delete everywhere</span> permanently
          deletes the MEGA original (when MegaTube tracks one) and removes the record here.
          This cannot be undone. Note: VINOVO has no file-delete API, so a VINOVO copy cannot
          be removed through MegaTube.
        </p>

        {error && (
          <p
            role="alert"
            className="mt-4 rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2.5 text-sm text-destructive"
          >
            {error}
          </p>
        )}

        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={deleting}
            autoFocus
            className="inline-flex h-10 items-center rounded-full px-4 text-sm font-medium text-muted transition-colors hover:bg-surface-hover hover:text-foreground disabled:opacity-50"
          >
            Cancel
          </button>
          {confirmingEverywhere ? (
            <button
              type="button"
              onClick={() => void confirmDeleteEverywhere()}
              disabled={deleting}
              className="inline-flex h-10 items-center rounded-full bg-destructive px-5 text-sm font-medium text-white transition-colors hover:brightness-110 disabled:opacity-50"
            >
              {deleting ? 'Deleting…' : 'Yes, delete everywhere'}
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={() => setConfirmingEverywhere(true)}
                disabled={deleting}
                className="inline-flex h-10 items-center rounded-full px-4 text-sm font-medium text-destructive transition-colors hover:bg-destructive/10 disabled:opacity-50"
              >
                Delete everywhere…
              </button>
              <button
                type="button"
                onClick={() => void removeFromLibrary()}
                disabled={deleting}
                className="inline-flex h-10 items-center rounded-full bg-destructive px-5 text-sm font-medium text-white transition-colors hover:brightness-110 disabled:opacity-50"
              >
                {deleting ? 'Removing…' : 'Remove from library'}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
