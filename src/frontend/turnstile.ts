type TurnstileApi = {
  render(
    container: HTMLElement,
    options: {
      sitekey: string;
      execution: 'execute';
      appearance: 'interaction-only' | 'execute';
      callback: (token: string) => void;
      'error-callback': () => void;
      'expired-callback': () => void;
      'timeout-callback': () => void;
    },
  ): string;
  execute(widgetId: string): void;
  reset(widgetId: string): void;
  remove(widgetId: string): void;
};

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

export class TurnstileBlockedError extends Error {
  constructor() {
    super('TURNSTILE_BLOCKED');
  }
}

const SCRIPT_URL = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
const LOAD_TIMEOUT_MS = 10_000;
const EXEC_TIMEOUT_MS = 15_000;

function turnstileSiteKey(value = import.meta.env?.VITE_TURNSTILE_SITE_KEY ?? ''): string | null {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Invisible Cloudflare Turnstile client. Produces a fresh single-use token on send
 * with zero visible CAPTCHA widget, and reports a clear error if blocked by a privacy tool.
 */
export class TurnstileClient {
  private readonly siteKey: string | null;
  private scriptPromise: Promise<TurnstileApi> | null = null;
  private container: HTMLDivElement | null = null;
  private widgetId: string | null = null;
  private pendingResolve: ((token: string) => void) | null = null;
  private pendingReject: ((error: Error) => void) | null = null;
  private disposed = false;

  constructor(siteKey: string | null = turnstileSiteKey()) {
    this.siteKey = siteKey;
  }

  get enabled(): boolean {
    return this.siteKey !== null;
  }

  private loadScript(signal: AbortSignal): Promise<TurnstileApi> {
    if (window.turnstile) return Promise.resolve(window.turnstile);
    if (this.scriptPromise) return this.scriptPromise;

    this.scriptPromise = new Promise<TurnstileApi>((resolve, reject) => {
      const existing = document.querySelector<HTMLScriptElement>('script[data-mikiru-turnstile]');
      const script = existing ?? document.createElement('script');
      let settled = false;
      const finish = (api?: TurnstileApi, err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        if (api) resolve(api);
        else {
          this.scriptPromise = null;
          reject(err ?? new TurnstileBlockedError());
        }
      };
      const onAbort = () => finish(undefined, new DOMException('Aborted', 'AbortError'));
      const timer = setTimeout(() => finish(undefined, new TurnstileBlockedError()), LOAD_TIMEOUT_MS);
      signal.addEventListener('abort', onAbort, { once: true });

      script.addEventListener('load', () => {
        if (window.turnstile) finish(window.turnstile);
        else finish(undefined, new TurnstileBlockedError());
      }, { once: true });
      script.addEventListener('error', () => finish(undefined, new TurnstileBlockedError()), { once: true });

      if (!existing) {
        script.dataset.mikiruTurnstile = '1';
        script.src = SCRIPT_URL;
        script.async = true;
        script.defer = true;
        document.head.append(script);
      }
    });

    return this.scriptPromise;
  }

  async token(signal: AbortSignal): Promise<string | null> {
    if (!this.siteKey || this.disposed) return null;
    signal.throwIfAborted();
    const api = await this.loadScript(signal);
    signal.throwIfAborted();

    if (!this.container) {
      const host = document.createElement('div');
      host.className = 'sr-only';
      host.setAttribute('aria-hidden', 'true');
      document.body.append(host);
      this.container = host;
    }

    if (this.widgetId === null) {
      this.widgetId = api.render(this.container, {
        sitekey: this.siteKey,
        execution: 'execute',
        appearance: 'execute',
        callback: (tok: string) => {
          const resolve = this.pendingResolve;
          this.pendingResolve = null;
          this.pendingReject = null;
          resolve?.(tok);
        },
        'error-callback': () => {
          const reject = this.pendingReject;
          this.pendingResolve = null;
          this.pendingReject = null;
          reject?.(new TurnstileBlockedError());
        },
        'expired-callback': () => {
          const reject = this.pendingReject;
          this.pendingResolve = null;
          this.pendingReject = null;
          reject?.(new TurnstileBlockedError());
        },
        'timeout-callback': () => {
          const reject = this.pendingReject;
          this.pendingResolve = null;
          this.pendingReject = null;
          reject?.(new TurnstileBlockedError());
        },
      });
    } else {
      api.reset(this.widgetId);
    }

    const widgetId = this.widgetId;
    return await new Promise<string>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
      };
      const done = (tok?: string, err?: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        this.pendingResolve = null;
        this.pendingReject = null;
        if (tok !== undefined) resolve(tok);
        else reject(err ?? new TurnstileBlockedError());
      };
      const onAbort = () => done(undefined, new DOMException('Aborted', 'AbortError'));
      const timer = setTimeout(() => done(undefined, new TurnstileBlockedError()), EXEC_TIMEOUT_MS);
      signal.addEventListener('abort', onAbort, { once: true });

      this.pendingResolve = tok => done(tok);
      this.pendingReject = err => done(undefined, err);

      try {
        api.execute(widgetId);
      } catch {
        done(undefined, new TurnstileBlockedError());
      }
    });
  }

  dispose(): void {
    this.disposed = true;
    this.pendingReject?.(new DOMException('Disposed', 'AbortError'));
    this.pendingResolve = null;
    this.pendingReject = null;
    if (this.widgetId !== null && window.turnstile) {
      try { window.turnstile.remove(this.widgetId); } catch { /* ignore */ }
    }
    this.widgetId = null;
    this.container?.remove();
    this.container = null;
  }
}
