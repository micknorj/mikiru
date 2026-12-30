import type { CharacterProfile } from '../../shared/characters.ts';
import { button, node } from './dom.ts';

type ResetModal = {
  dialog: HTMLDialogElement;
  open(character: CharacterProfile): void;
  dispose(): void;
};

export function createResetModal(handlers: { onConfirm: () => void; onClose: () => void }): ResetModal {
  const dialog = node('dialog', 'reset-dialog');
  const title = node('h2', '', 'Reset Mikiru?');
  title.id = 'reset-title';
  dialog.setAttribute('aria-labelledby', title.id);

  const copy = node('p', '');
  copy.id = 'reset-copy';
  dialog.setAttribute('aria-describedby', copy.id);

  const actions = node('div', 'dialog-actions');
  const cancelButton = button('secondary', 'Cancel');
  const confirmButton = button('danger', 'Reset');
  actions.append(cancelButton, confirmButton);
  dialog.append(title, copy, actions);

  let pointerStartedOutside = false;

  const close = () => {
    if (dialog.open) dialog.close();
  };

  const outside = (event: MouseEvent): boolean => {
    const rect = dialog.getBoundingClientRect();
    return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom;
  };
  const onPointerDown = (event: PointerEvent) => {
    pointerStartedOutside = event.target === dialog && outside(event);
  };
  const onPointerCancel = () => { pointerStartedOutside = false; };
  const onClick = (event: MouseEvent) => {
    const dismiss = pointerStartedOutside && event.target === dialog && outside(event);
    pointerStartedOutside = false;
    if (dismiss) close();
  };
  const onClose = () => {
    pointerStartedOutside = false;
    handlers.onClose();
  };

  cancelButton.onclick = close;
  confirmButton.onclick = () => {
    if (!dialog.open) return;
    close();
    handlers.onConfirm();
  };

  dialog.addEventListener('pointerdown', onPointerDown);
  dialog.addEventListener('pointercancel', onPointerCancel);
  dialog.addEventListener('click', onClick);
  dialog.addEventListener('close', onClose);

  return {
    dialog,
    open(character) {
      if (dialog.open) return;
      title.textContent = `Reset ${character.displayName}?`;
      copy.textContent =
        `This clears your local chat history, ${character.displayName}'s working memory, and your progress with ${character.displayName} stored in this browser. Other characters and your Scene Detail setting stay saved, and messages already processed upstream cannot be erased locally. This can't be undone.`;
      dialog.showModal();
      cancelButton.focus({ preventScroll: true });
    },
    dispose() {
      dialog.removeEventListener('pointerdown', onPointerDown);
      dialog.removeEventListener('pointercancel', onPointerCancel);
      dialog.removeEventListener('click', onClick);
      dialog.removeEventListener('close', onClose);
    },
  };
}
