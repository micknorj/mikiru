import { button, node } from './dom.ts';

type AboutModal = {
  dialog: HTMLDialogElement;
  open(): void;
  dispose(): void;
};

/**
 * Shared-design About dialog (`dialog.about` + `.about-copy` + `.about-close`)
 * driven purely by ../design/src/base.css properties and native CSS transitions
 * (no custom Mikiru dialog overrides, no JS WAAPI open/close animation).
 */
export function createAboutModal(): AboutModal {
  const dialog = node('dialog', 'about');
  const closeButton = button('about-close', '×');
  closeButton.setAttribute('aria-label', 'Close');

  const copy = node('div', 'about-copy');

  const title = node('h2', '', 'About Mikiru');
  title.id = 'about-title';
  dialog.setAttribute('aria-labelledby', title.id);

  const intro = node(
    'p',
    '',
    'Mikiru is a character-chat web app from Mick’s Lab. Conversations evolve over time through local working memory, mood, and relationship state.',
  );

  const privacy = node(
    'p',
    '',
    'Your chats, working memory, mood, and relationship state stay in this browser’s IndexedDB storage under the micknorj.github.io site origin. Sending a message passes selected context through a Cloudflare Worker to Groq (under Groq’s standard data retention policy, not Zero Data Retention), with automatic fallback to free Cloudflare Workers AI, and runs Invisible Cloudflare Turnstile anti-abuse checks. There are no user accounts, server-side chat database, or analytics.',
  );

  const reset = node(
    'p',
    '',
    'Resetting from the chat options menu beside Send, or typing “reset yourself” in chat, clears local chats, memory, and progress while keeping your Scene Detail preference. Resetting cannot erase messages already processed upstream.',
  );

  const credit = node('p', '', "© 2026 micknorj · Mick's Lab · ");
  const github = node('a', '', 'GitHub');
  github.href = 'https://github.com/micknorj';
  github.target = '_blank';
  github.rel = 'noopener noreferrer';
  credit.append(github);

  copy.append(title, intro, privacy, reset, credit);
  dialog.append(closeButton, copy);

  let previousFocus: HTMLElement | null = null;
  let pointerStartedOutside = false;

  const close = () => {
    if (dialog.open) dialog.close();
  };

  const onPointerDown = (event: PointerEvent) => {
    pointerStartedOutside = event.target === dialog;
  };
  const onPointerCancel = () => {
    pointerStartedOutside = false;
  };
  const onClick = (event: MouseEvent) => {
    const dismiss = pointerStartedOutside && event.target === dialog;
    pointerStartedOutside = false;
    if (dismiss) close();
  };
  const onClose = () => {
    pointerStartedOutside = false;
    if (previousFocus && previousFocus.isConnected && !previousFocus.hasAttribute('disabled')) {
      previousFocus.focus({ preventScroll: true });
    }
    previousFocus = null;
  };

  closeButton.onclick = close;
  dialog.addEventListener('pointerdown', onPointerDown);
  dialog.addEventListener('pointercancel', onPointerCancel);
  dialog.addEventListener('click', onClick);
  dialog.addEventListener('close', onClose);

  return {
    dialog,
    open() {
      if (dialog.open) return;
      previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      dialog.showModal();
      closeButton.focus({ preventScroll: true });
    },
    dispose() {
      dialog.removeEventListener('pointerdown', onPointerDown);
      dialog.removeEventListener('pointercancel', onPointerCancel);
      dialog.removeEventListener('click', onClick);
      dialog.removeEventListener('close', onClose);
    },
  };
}
