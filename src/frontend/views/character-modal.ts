import { CHARACTER_IDS, CHARACTERS, type CharacterId } from '../../shared/characters.ts';
import { characterArtUrl } from '../api.ts';
import { button, node } from './dom.ts';

type CharacterModal = {
  dialog: HTMLDialogElement;
  open(activeId: CharacterId): void;
  dispose(): void;
};

/**
 * Promoted Editorial Split Sheet Switch Character dialog:
 * full-scrim borderless dialog mirroring `dialog.about`, with full-bleed
 * edge-to-edge portrait cards, bottom-left typography over a smooth dark fade
 * scrim, and zero visible "Active" badge.
 */
export function createCharacterModal(
  apiBase: URL | null,
  handlers: { onSelect: (characterId: CharacterId) => void; onClose: () => void },
): CharacterModal {
  const dialog = node('dialog', 'character-dialog');
  dialog.setAttribute('aria-label', 'Switch Character');

  const closeButton = button('about-close character-dialog-close', '×');
  closeButton.setAttribute('aria-label', 'Close');

  const sheet = node('div', 'character-dialog-sheet');
  const list = node('div', 'character-list');
  const cards = new Map<CharacterId, HTMLButtonElement>();

  for (const id of CHARACTER_IDS) {
    const profile = CHARACTERS[id];
    const card = button('character-card', '');
    card.dataset.characterChoice = id;

    const art = document.createElement('img');
    art.className = 'character-card-art';
    art.alt = '';
    art.draggable = false;
    art.crossOrigin = 'anonymous';
    art.decoding = 'async';
    art.loading = 'lazy';
    const artSrc = characterArtUrl(apiBase, 'md', id);
    if (artSrc) {
      art.src = artSrc;
      art.onerror = () => { art.hidden = true; };
    } else {
      art.hidden = true;
    }

    const content = node('span', 'character-card-content');
    const name = node('span', 'character-card-name', profile.fullName);
    const desc = node('span', 'character-card-desc', profile.description);
    content.append(name, desc);

    card.append(art, content);

    card.onclick = () => {
      const wasActive = card.getAttribute('aria-current') === 'true';
      close();
      if (!wasActive) handlers.onSelect(id);
    };

    cards.set(id, card);
    list.append(card);
  }

  sheet.append(list);
  dialog.append(closeButton, sheet);

  let previousFocus: HTMLElement | null = null;
  let pointerStartedOutside = false;

  const close = () => {
    if (dialog.open) dialog.close();
  };

  const onPointerDown = (event: PointerEvent) => {
    pointerStartedOutside = event.target === dialog;
  };
  const onPointerCancel = () => { pointerStartedOutside = false; };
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
    handlers.onClose();
  };

  closeButton.onclick = close;
  dialog.addEventListener('pointerdown', onPointerDown);
  dialog.addEventListener('pointercancel', onPointerCancel);
  dialog.addEventListener('click', onClick);
  dialog.addEventListener('close', onClose);

  return {
    dialog,
    open(activeId) {
      if (dialog.open) return;
      previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      for (const id of CHARACTER_IDS) {
        const card = cards.get(id)!;
        const isActive = id === activeId;
        card.classList.toggle('is-active', isActive);
        if (isActive) card.setAttribute('aria-current', 'true');
        else card.removeAttribute('aria-current');
      }
      dialog.showModal();
      const focusTarget = cards.get(activeId) ?? closeButton;
      focusTarget.focus({ preventScroll: true });
    },
    dispose() {
      dialog.removeEventListener('pointerdown', onPointerDown);
      dialog.removeEventListener('pointercancel', onPointerCancel);
      dialog.removeEventListener('click', onClick);
      dialog.removeEventListener('close', onClose);
    },
  };
}
