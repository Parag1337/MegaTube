'use client';

import { useCallback, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui';
import { PlayIcon } from '@/components/icons';

const HISTORY_KEY = 'megatube:startVideoHistory';
const HISTORY_MAX = 50;

function readHistory(): number[] {
  try {
    const raw = sessionStorage.getItem(HISTORY_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed)
      ? parsed.filter((id): id is number => Number.isInteger(id) && (id as number) > 0)
      : [];
  } catch {
    return [];
  }
}

function remember(id: number): void {
  try {
    const history = [...readHistory().filter((v) => v !== id), id].slice(-HISTORY_MAX);
    sessionStorage.setItem(HISTORY_KEY, JSON.stringify(history));
  } catch {
    // sessionStorage unavailable (private mode): repeats become possible,
    // playback itself is unaffected.
  }
}

/**
 * Shuffle page "Start Video": asks the server for one playable random
 * video (excluding this session's recently started ones), then navigates
 * to the existing video page — whose player autoplays when the browser
 * permits and otherwise shows its normal controls. Never marks a video
 * as watched and never touches the original files.
 */
export function StartVideoButton() {
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = useCallback(async () => {
    if (loading) return;
    setLoading(true);
    setError(null);
    try {
      const excludeIds = readHistory().join(',');
      const res = await fetch(
        `/api/videos/random-one${excludeIds ? `?excludeIds=${encodeURIComponent(excludeIds)}` : ''}`,
        { cache: 'no-store' },
      );
      const data = (await res.json().catch(() => ({}))) as { id?: unknown; slug?: unknown; error?: unknown };
      if (!res.ok || typeof data.slug !== 'string' || !data.slug) {
        setError(
          typeof data.error === 'string'
            ? data.error
            : 'Could not pick a video right now. Please try again.',
        );
        setLoading(false);
        return;
      }
      if (Number.isInteger(data.id)) remember(data.id as number);
      router.push(`/video/${data.slug}`);
    } catch {
      setError('Could not pick a video right now. Please try again.');
      setLoading(false);
    }
  }, [loading, router]);

  return (
    <span className="inline-flex shrink-0 flex-col items-end gap-1">
      <Button type="button" variant="primary" size="sm" disabled={loading} onClick={() => void start()}>
        <PlayIcon className="h-3.5 w-3.5" />
        {loading ? 'Picking…' : 'Start Video'}
      </Button>
      {error && (
        <span role="alert" className="text-right text-[11px] text-muted">
          {error}
        </span>
      )}
    </span>
  );
}
