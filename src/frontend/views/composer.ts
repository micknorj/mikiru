import { validateUserDraft } from '../../shared/context.ts';
import type { Settings } from '../settings.ts';
import { button, node, svgIcon } from './dom.ts';

export type Composer = {
  element: HTMLDivElement;
  value(): string;
  setValue(text: string): void;
  focus(): void;
  resize(): void;
  refreshOptions(): void;
  openMenu(): void;
  closeMenu(): void;
  dispose(): void;
  update(options: {
    characterName: string;
    disabled: boolean;
    canSend: boolean;
    inFlight: boolean;
    statusText: string;
  }): void;
};

export function isResetCommand(text: string): boolean {
  return text.trim().toLowerCase() === 'reset yourself';
}

export function createComposer(
  settings: Settings,
  handlers: {
    onSubmit: (text: string) => void;
    onSwitchCharacter: () => void;
    onResetCommand: () => void;
    onStop: () => void;
    onDraftChange: (text: string) => void;
  },
): Composer {
  const element = node('div', 'bottom');
  const status = node('p', 'status');
  status.id = 'composer-status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');

  const form = node('form', 'composer');
  const inputWrap = node('div', 'input-wrap');
  const inputArea = node('div', 'input-area');
  const input = node('textarea', 'input');
  input.placeholder = 'Say something…';
  input.rows = 1;
  input.setAttribute('aria-label', 'Message');
  input.setAttribute('aria-describedby', status.id);

  // Left-of-Send flat hue-matched options menu (Scene Detail + Switch Character | subtle divider | Reset)
  const actions = node('div', 'composer-actions');
  const optionsAnchor = node('div', 'options-anchor');

  const optionsButton = button('options-button', '');
  optionsButton.setAttribute('aria-label', 'Chat options');
  optionsButton.title = 'Chat options';
  optionsButton.setAttribute('aria-haspopup', 'menu');
  optionsButton.setAttribute('aria-expanded', 'false');
  optionsButton.setAttribute('aria-controls', 'composer-options-menu');
  optionsButton.append(svgIcon('options-icon', '0 0 24 24', [
    ['circle', { cx: '6', cy: '12', r: '1.5', fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: '12', cy: '12', r: '1.5', fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: '18', cy: '12', r: '1.5', fill: 'currentColor', stroke: 'none' }],
  ]));

  const optionsMenu = node('div', 'options-menu');
  optionsMenu.id = 'composer-options-menu';
  optionsMenu.setAttribute('role', 'menu');
  optionsMenu.setAttribute('aria-label', 'Chat options');
  optionsMenu.hidden = true;

  const sceneItem = button('options-item options-toggle', '');
  sceneItem.setAttribute('role', 'menuitemcheckbox');
  sceneItem.setAttribute('aria-checked', String(settings.descriptions));
  const sceneLabel = node('span', 'options-label', 'Scene Detail');
  const sceneBox = node('span', 'options-checkbox');
  sceneBox.setAttribute('aria-hidden', 'true');
  sceneBox.append(svgIcon('options-checkbox-tick', '0 0 24 24', [
    ['path', { d: 'M5 12.5 9.8 17.2 19 7.8' }],
  ]));
  sceneItem.append(sceneLabel, sceneBox);

  const sceneStatus = node('p', 'options-status');
  sceneStatus.setAttribute('role', 'status');
  sceneStatus.hidden = true;

  const switchItem = button('options-item', 'Switch Character');
  switchItem.setAttribute('role', 'menuitem');

  const divider = node('div', 'options-divider');
  divider.setAttribute('role', 'separator');

  const resetItem = button('options-item options-danger', 'Reset Mikiru…');
  resetItem.setAttribute('role', 'menuitem');

  optionsMenu.append(sceneItem, sceneStatus, switchItem, divider, resetItem);
  optionsAnchor.append(optionsButton, optionsMenu);

  const sendButton = node('button', 'send-button');
  sendButton.type = 'submit';
  sendButton.setAttribute('aria-label', 'Send');
  sendButton.title = 'Send';
  sendButton.append(svgIcon('send-arrow', '0 0 24 24', [
    ['path', { d: 'M12 19V5m-6 6 6-6 6 6' }],
  ]));

  const stopButton = button('stop-button', '');
  stopButton.setAttribute('aria-label', 'Stop generating');
  stopButton.title = 'Stop generating';
  stopButton.hidden = true;
  stopButton.append(svgIcon('stop-icon', '0 0 24 24', [
    ['rect', { x: '7', y: '7', width: '10', height: '10', rx: '2', fill: 'currentColor', stroke: 'none' }],
  ]));

  actions.append(optionsAnchor, sendButton, stopButton);
  inputArea.append(input);
  inputWrap.append(inputArea, actions);
  form.append(inputWrap);
  element.append(status, form);

  let canSendCurrent = false;
  const menuItems = [sceneItem, switchItem, resetItem];

  const refreshOptions = () => {
    const enabled = settings.descriptions;
    sceneItem.setAttribute('aria-checked', String(enabled));
    sceneItem.classList.toggle('is-checked', enabled);
  };
  refreshOptions();

  const closeMenu = (restoreFocus = false) => {
    if (optionsMenu.hidden) return;
    optionsMenu.hidden = true;
    optionsButton.setAttribute('aria-expanded', 'false');
    sceneStatus.hidden = true;
    sceneStatus.textContent = '';
    if (restoreFocus && !optionsButton.disabled) optionsButton.focus({ preventScroll: true });
  };

  const openMenu = () => {
    refreshOptions();
    optionsMenu.hidden = false;
    optionsButton.setAttribute('aria-expanded', 'true');
    sceneItem.focus({ preventScroll: true });
  };

  optionsButton.onclick = () => {
    if (optionsMenu.hidden) openMenu();
    else closeMenu(false);
  };

  optionsButton.onkeydown = event => {
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      if (optionsMenu.hidden) openMenu();
    }
  };

  sceneItem.onclick = event => {
    event.stopPropagation();
    const next = !settings.descriptions;
    const saved = settings.setDescriptions(next);
    refreshOptions();
    if (!saved) {
      sceneStatus.textContent = 'Setting could not be saved.';
      sceneStatus.hidden = false;
    } else {
      sceneStatus.textContent = '';
      sceneStatus.hidden = true;
    }
  };

  switchItem.onclick = event => {
    event.stopPropagation();
    closeMenu(false);
    handlers.onSwitchCharacter();
  };

  resetItem.onclick = event => {
    event.stopPropagation();
    closeMenu(false);
    handlers.onResetCommand();
  };

  optionsMenu.onkeydown = event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
      return;
    }
    if (event.key === 'Tab') {
      closeMenu(false);
      return;
    }
    const index = menuItems.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      menuItems[(index + 1 + menuItems.length) % menuItems.length]!.focus({ preventScroll: true });
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      menuItems[(index - 1 + menuItems.length) % menuItems.length]!.focus({ preventScroll: true });
    } else if (event.key === 'Home') {
      event.preventDefault();
      menuItems[0]!.focus({ preventScroll: true });
    } else if (event.key === 'End') {
      event.preventDefault();
      menuItems[menuItems.length - 1]!.focus({ preventScroll: true });
    }
  };

  const onDocumentPointerDown = (event: PointerEvent) => {
    if (optionsMenu.hidden) return;
    if (!optionsAnchor.contains(event.target as Node)) closeMenu(false);
  };
  document.addEventListener('pointerdown', onDocumentPointerDown);

  const resize = () => {
    if (!input.isConnected || input.offsetParent === null) return;
    input.style.height = 'auto';
    const contentHeight = input.scrollHeight;
    input.style.height = `${contentHeight}px`;
    if (contentHeight > input.clientHeight) {
      const lineHeight = parseFloat(getComputedStyle(input).lineHeight) || 24;
      input.style.height = `${Math.max(lineHeight, Math.floor(input.clientHeight / lineHeight) * lineHeight)}px`;
    }
    if (input.selectionStart === input.value.length && input.selectionEnd === input.value.length) {
      input.scrollTop = input.scrollHeight;
    }
  };

  form.onsubmit = event => {
    event.preventDefault();
    const text = input.value;
    if (!text.trim()) return;
    if (isResetCommand(text)) {
      closeMenu(false);
      handlers.onResetCommand();
      return;
    }
    const check = validateUserDraft(text);
    if (!check.ok) {
      handlers.onDraftChange(text);
      return;
    }
    if (!canSendCurrent) return;
    closeMenu(false);
    input.value = '';
    resize();
    handlers.onSubmit(text);
  };

  input.oninput = () => {
    resize();
    handlers.onDraftChange(input.value);
  };

  input.onkeydown = event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      if (!sendButton.hidden && !sendButton.disabled) form.requestSubmit();
    }
  };

  stopButton.onclick = () => handlers.onStop();

  return {
    element,
    value: () => input.value,
    setValue(text: string) {
      input.value = text;
      resize();
    },
    focus() {
      if (!input.disabled) input.focus({ preventScroll: true });
    },
    resize,
    refreshOptions,
    openMenu,
    closeMenu: () => closeMenu(false),
    dispose() {
      document.removeEventListener('pointerdown', onDocumentPointerDown);
    },
    update({ characterName, disabled, canSend, inFlight, statusText }) {
      canSendCurrent = canSend;
      input.disabled = disabled;
      optionsButton.disabled = disabled;
      resetItem.textContent = `Reset ${characterName}…`;
      if (disabled) closeMenu(false);

      const text = input.value;
      const reset = isResetCommand(text);
      const draft = validateUserDraft(text);
      const tooLong = !reset && !draft.ok && (draft.reason === 'too_long_chars' || draft.reason === 'too_long_bytes');
      input.setAttribute('aria-invalid', String(tooLong));

      sendButton.hidden = inFlight;
      stopButton.hidden = !inFlight;
      stopButton.disabled = disabled;
      sendButton.disabled = disabled || !text.trim() || (!reset && (!draft.ok || !canSend));
      status.textContent = statusText;
    },
  };
}
