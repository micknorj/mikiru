type TurnstileApi = {
  render(
    container: HTMLElement,
    options: {
      sitekey: string;
      execution: 'execute';
      appearance: 'interaction-only' | 'execute';
      callback: (token: string) => void;
      'error-callback': (errorCode?: string | number) => boolean;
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

export class TurnstileChallengeError extends Error {
  readonly errorCode: string | undefined;

  constructor(errorCode?: string) {
    super('TURNSTILE_FAILED');
    this.errorCode = errorCode;
  }
}

const SCRIPT_URL = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
const LOAD_TIMEOUT_MS = 10_000;
const EXEC_TIMEOUT_MS = 15_000;
const SITEKEY_PATTERN = /^[A-Za-z0-9_-]{10,128}$/;

export function turnstileSiteKey(value = import.meta.env?.VITE_TURNSTILE_SITE_KEY ?? ''): string | null {
  const trimmed = value.trim();
  return SITEKEY_PATTERN.test(trimmed) ? trimmed : null;
}

function classifyErrorCode(raw?: string | number): Error {
  const code = raw === undefined ? '' : String(raw).trim();
  // Cloudflare Turnstile error 200500 indicates the Turnstile iframe itself failed to load (commonly blocked).
  if (code === '200500') return new TurnstileBlockedError();
  return new TurnstileChallengeError(code || undefined);
}

/**
 * Invisible Cloudflare Turnstile client. Produces a fresh single-use token on send
 * with zero visible CAPTCHA widget, and distinguishes blocked scripts/iframes from
 * challenge/configuration failures.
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

    // Remove any stale script tag from an earlier failed/timed-out attempt so retries reload cleanly.
    document.querySelector('script[data-mikiru-turnstile]')?.remove();

    this.scriptPromise = new Promise<TurnstileApi>((resolve, reject) => {
      const script = document.createElement('script');
      let settled = false;
      const finish = (api?: TurnstileApi, err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        if (api) {
          resolve(api);
        } else {
          this.scriptPromise = null;
          script.remove();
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

      script.dataset.mikiruTurnstile = '1';
      script.src = SCRIPT_URL;
      script.async = true;
      document.head.append(script);
    });

    return this.scriptPromise;
  }

  private ensureContainer(): HTMLDivElement {
    if (!this.container) {
      const host = document.createElement('div');
      host.setAttribute('aria-hidden', 'true');
      host.style.position = 'fixed';
      host.style.bottom = '0';
      host.style.right = '0';
      host.style.width = '0';
      host.style.height = '0';
      host.style.overflow = 'hidden';
      host.style.pointerEvents = 'none';
      document.body.append(host);
      this.container = host;
    }
    return this.container;
  }

  private renderWidget(api: TurnstileApi): string {
    const container = this.ensureContainer();
    return api.render(container, {
      sitekey: this.siteKey!,
      execution: 'execute',
      appearance: 'execute',
      callback: (tok: string) => {
        const resolve = this.pendingResolve;
        this.pendingResolve = null;
        this.pendingReject = null;
        resolve?.(tok);
      },
      'error-callback': (errorCode?: string | number) => {
        const reject = this.pendingReject;
        this.pendingResolve = null;
        this.pendingReject = null;
        reject?.(classifyErrorCode(errorCode));
        return true;
      },
      'expired-callback': () => {
        const reject = this.pendingReject;
        this.pendingResolve = null;
        this.pendingReject = null;
        reject?.(new TurnstileChallengeError('expired'));
      },
      'timeout-callback': () => {
        const reject = this.pendingReject;
        this.pendingResolve = null;
        this.pendingReject = null;
        reject?.(new TurnstileChallengeError('timeout'));
      },
    });
  }

  async token(signal: AbortSignal): Promise<string | null> {
    if (!this.siteKey || this.disposed) return null;
    signal.throwIfAborted();
    const api = await this.loadScript(signal);
    signal.throwIfAborted();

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
        else reject(err ?? new TurnstileChallengeError());
      };
      const onAbort = () => done(undefined, new DOMException('Aborted', 'AbortError'));
      const timer = setTimeout(() => done(undefined, new TurnstileChallengeError('timeout')), EXEC_TIMEOUT_MS);
      signal.addEventListener('abort', onAbort, { once: true });

      this.pendingResolve = tok => done(tok);
      this.pendingReject = err => done(undefined, err);

      try {
        if (this.widgetId === null) {
          this.widgetId = this.renderWidget(api);
        } else {
          try {
            api.reset(this.widgetId);
          } catch {
            try { api.remove(this.widgetId); } catch { /* ignore */ }
            this.widgetId = this.renderWidget(api);
          }
        }
        api.execute(this.widgetId);
      } catch {
        this.widgetId = null;
        done(undefined, new TurnstileChallengeError());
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
