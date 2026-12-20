/**
 * Deferred location-change notifications for the app shell.
 *
 * Next's App Router emits no public navigation event, and a same-path
 * query change does not re-render the root layout, so the shell patches
 * `history.pushState`/`replaceState` (once) plus `popstate` to learn
 * about URL changes (drives the Shuffle active-tab state).
 *
 * Notifications are ALWAYS deferred to a microtask and coalesced:
 * Next updates browser history from within its own insertion-effect
 * phase, and React forbids scheduling state updates there
 * ("useInsertionEffect must not schedule updates") — notifying
 * subscribers synchronously from the patched history methods runs
 * their `useSyncExternalStore` setState inside that phase. Deferring
 * moves the update after the synchronous history call completes, and
 * listeners read the already-updated `window.location` when called.
 *
 * Cleanup is inherent: the flush iterates the live listener set, so a
 * listener unsubscribed before the microtask runs is never called.
 */

export interface LocationLike {
  history: {
    pushState: (data: unknown, unused: string, url?: string | URL | null) => void;
    replaceState: (data: unknown, unused: string, url?: string | URL | null) => void;
  };
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
}

export interface LocationNotifier {
  subscribe(callback: () => void): () => void;
}

export function createLocationNotifier(win: LocationLike): LocationNotifier {
  const listeners = new Set<() => void>();
  let patched = false;
  let scheduled = false;

  function notify(): void {
    for (const listener of [...listeners]) listener();
  }

  function scheduleNotify(): void {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      notify();
    });
  }

  function patchHistory(): void {
    if (patched) return;
    patched = true;
    const originalPushState = win.history.pushState.bind(win.history);
    const originalReplaceState = win.history.replaceState.bind(win.history);
    win.history.pushState = (...args: Parameters<LocationLike['history']['pushState']>) => {
      originalPushState(...args);
      scheduleNotify();
    };
    win.history.replaceState = (...args: Parameters<LocationLike['history']['replaceState']>) => {
      originalReplaceState(...args);
      scheduleNotify();
    };
    win.addEventListener('popstate', scheduleNotify);
  }

  return {
    subscribe(callback: () => void): () => void {
      patchHistory();
      listeners.add(callback);
      return () => {
        listeners.delete(callback);
      };
    },
  };
}

let singleton: LocationNotifier | null = null;

/** Process-wide notifier bound to the real `window` (client only). */
export function getLocationNotifier(): LocationNotifier {
  if (!singleton) singleton = createLocationNotifier(window);
  return singleton;
}
