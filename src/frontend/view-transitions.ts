import type { TransitionOptions, View, ViewTransition } from './navigation.ts';

const EASE_SILK = 'cubic-bezier(0.22, 1, 0.36, 1)';

type ViewTransitionController = ViewTransition & {
  dispose(): void;
};

/**
 * Smoothed 03-cinematic-depth-push Landing <-> Chat transition.
 * Strictly GPU-composited (`transform: scale3d(...)` + `opacity` only),
 * sets `will-change` only during active playback, handles mid-flight reversal
 * cleanly, and snaps immediately for `{ instant: true }` or `prefers-reduced-motion`.
 */
export function createViewTransitions(options: {
  app: HTMLElement;
  landing: HTMLElement;
  chat: HTMLElement;
  onBeforeAnimate: (to: View) => void;
  onCancelArtwork?: () => void;
}): ViewTransitionController {
  const { app, landing, chat, onBeforeAnimate, onCancelArtwork } = options;
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

  let activeCancel: (() => void) | null = null;
  let disposed = false;

  const cancelActive = () => {
    if (!activeCancel) return;
    const cancel = activeCancel;
    activeCancel = null;
    cancel();
  };

  const onReducedChange = () => {
    if (reducedMotion.matches) cancelActive();
  };
  reducedMotion.addEventListener('change', onReducedChange);

  const transition = async (
    from: View,
    to: View,
    applyView: () => void,
    opts?: TransitionOptions,
  ): Promise<boolean> => {
    cancelActive();
    onCancelArtwork?.();

    if (disposed || from === to || opts?.instant || reducedMotion.matches) {
      applyView();
      return !disposed;
    }

    const outgoing = from === 'landing' ? landing : chat;
    const incoming = to === 'landing' ? landing : chat;
    const animations: Animation[] = [];

    onBeforeAnimate(to);
    landing.hidden = false;
    chat.hidden = false;
    app.classList.add('is-transitioning');
    app.dataset.transitioning = 'true';
    outgoing.classList.add('is-transition-outgoing');
    incoming.classList.add('is-transition-incoming');
    outgoing.style.willChange = 'transform, opacity';
    incoming.style.willChange = 'transform, opacity';

    let settled = false;
    let resolveDone!: (completed: boolean) => void;
    const donePromise = new Promise<boolean>(resolve => { resolveDone = resolve; });

    const cleanupDom = () => {
      clearTimeout(safetyTimer);
      for (const anim of animations) {
        try { anim.cancel(); } catch { /* ignore */ }
      }
      animations.length = 0;
      outgoing.style.willChange = '';
      incoming.style.willChange = '';
      outgoing.classList.remove('is-transition-outgoing');
      incoming.classList.remove('is-transition-incoming');
      app.classList.remove('is-transitioning');
      delete app.dataset.transitioning;
    };

    const finish = (completed: boolean) => {
      if (settled) return;
      settled = true;
      if (activeCancel === cancel) activeCancel = null;
      // Hide outgoing view BEFORE releasing WAAPI animations and transition layout
      // so neither view blinks back to opacity 1 or snaps for a frame on completion.
      if (completed) applyView();
      cleanupDom();
      resolveDone(completed);
    };

    const cancel = () => finish(false);
    activeCancel = cancel;

    const safetyTimer = setTimeout(() => finish(true), 800);

    if (typeof outgoing.animate === 'function' && typeof incoming.animate === 'function') {
      if (to === 'chat') {
        animations.push(
          outgoing.animate(
            [
              { opacity: 1, transform: 'scale3d(1, 1, 1)' },
              { opacity: 0, transform: 'scale3d(1.022, 1.022, 1)' },
            ],
            { duration: 420, easing: EASE_SILK, fill: 'both' },
          ),
          incoming.animate(
            [
              { opacity: 0, transform: 'scale3d(0.988, 0.988, 1)' },
              { opacity: 1, transform: 'scale3d(1, 1, 1)' },
            ],
            { duration: 460, delay: 40, easing: EASE_SILK, fill: 'both' },
          ),
        );
      } else {
        animations.push(
          outgoing.animate(
            [
              { opacity: 1, transform: 'scale3d(1, 1, 1)' },
              { opacity: 0, transform: 'scale3d(0.988, 0.988, 1)' },
            ],
            { duration: 380, easing: EASE_SILK, fill: 'both' },
          ),
          incoming.animate(
            [
              { opacity: 0, transform: 'scale3d(1.022, 1.022, 1)' },
              { opacity: 1, transform: 'scale3d(1, 1, 1)' },
            ],
            { duration: 460, delay: 40, easing: EASE_SILK, fill: 'both' },
          ),
        );
      }
    }

    void Promise.all(animations.map(a => a.finished.catch(() => {}))).then(() => finish(true));
    return donePromise;
  };

  return {
    transition,
    dispose() {
      disposed = true;
      cancelActive();
      reducedMotion.removeEventListener('change', onReducedChange);
    },
  };
}
