import './styles/base.css';
import './style.css';
import { CHARACTERS, type CharacterId } from '../shared/characters.ts';
import { Api, apiBase } from './api.ts';
import { createLandingArtwork } from './artwork.ts';
import { Controller } from './controller.ts';
import { MultiTab } from './multitab.ts';
import { initialViewForState, landingAction, Navigation } from './navigation.ts';
import { Settings, SETTINGS_KEY } from './settings.ts';
import { Storage } from './storage.ts';
import { TurnstileClient } from './turnstile.ts';
import { createAboutModal } from './views/about-modal.ts';
import { createCharacterModal } from './views/character-modal.ts';
import { createChatView, type BackgroundActivity } from './views/chat-view.ts';
import { createComposer, isResetCommand } from './views/composer.ts';
import { createLandingView } from './views/landing-view.ts';
import { createResetModal } from './views/reset-modal.ts';
import { createViewTransitions } from './view-transitions.ts';
import { LIMITS } from '../shared/config.ts';
import { validateUserDraft } from '../shared/context.ts';
import { moodGlowFromState } from '../shared/mood-tint.ts';

const settings = new Settings({
  getItem: key => localStorage.getItem(key),
  setItem: (key, value) => localStorage.setItem(key, value),
});

function applyCharacterTheme(characterId: CharacterId): void {
  const profile = CHARACTERS[characterId];
  document.documentElement.dataset.character = characterId;
  document.title = profile.pageTitle;
  const metaTheme = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (metaTheme) metaTheme.content = profile.themeColor;
}

// Apply persisted character synchronously before first view render to prevent palette flash on reload.
let activeCharacterId: CharacterId = settings.activeCharacter;
applyCharacterTheme(activeCharacterId);

const app = document.querySelector<HTMLElement>('#app')!;
const base = apiBase();
const turnstile = new TurnstileClient();
const api = new Api(
  base,
  globalThis.fetch.bind(globalThis),
  LIMITS.API_TIMEOUT_MS,
  turnstile.enabled ? signal => turnstile.token(signal) : undefined,
);

const storage = new Storage();
let tabs: MultiTab | null = null;
let controller: Controller | null = null;
let historyReady = false;
let warning = '';
let fatal = '';
let entryEpoch = 0;

// Dynamic background veil lifecycle: idle -> active (sending) -> settling (reply reveal + 2.8s hold) -> idle.
const GLOW_SETTLE_HOLD_MS = 2_800;
let bgActivity: BackgroundActivity = 'idle';
let glowSettleTimer: ReturnType<typeof setTimeout> | undefined;
let wasInFlight = false;
let lastTurnCount = 0;

function clearGlowSettleTimer(): void {
  if (glowSettleTimer !== undefined) {
    clearTimeout(glowSettleTimer);
    glowSettleTimer = undefined;
  }
}

function scheduleGlowIdle(): void {
  clearGlowSettleTimer();
  if (bgActivity !== 'settling') return;
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
    bgActivity = 'idle';
    render();
    return;
  }
  glowSettleTimer = setTimeout(() => {
    glowSettleTimer = undefined;
    if (bgActivity === 'settling') {
      bgActivity = 'idle';
      render();
    }
  }, GLOW_SETTLE_HOLD_MS);
}

const backendWarning = api.base ? '' : 'Chat is unavailable right now.';

const landingView = createLandingView(CHARACTERS[activeCharacterId], {
  onEnter: () => { void navigation.show('chat'); },
  onAbout: () => aboutModal.open(),
});

const artwork = createLandingArtwork(landingView.artSlot, api.base, activeCharacterId);

const composer = createComposer(settings, {
  onSubmit: text => { void controller?.send(text); },
  onSwitchCharacter: () => {
    if (!controller || controller.resetting) return;
    characterModal.open(controller.characterId);
  },
  onResetCommand: () => resetModal.open(CHARACTERS[activeCharacterId]),
  onStop: () => {
    controller?.stop();
    clearGlowSettleTimer();
    bgActivity = 'idle';
    wasInFlight = false;
    composer.focus();
    render();
  },
  onDraftChange: text => {
    if (!controller) return;
    controller.setDraft(text);
    if (isResetCommand(text) || !text.trim()) {
      controller.setInputError('');
    } else {
      const check = validateUserDraft(text);
      if (check.ok) controller.setInputError('');
      else if (check.reason === 'too_long_chars') controller.setInputError(`Message exceeds ${LIMITS.USER_CHARS.toLocaleString()} characters.`);
      else if (check.reason === 'too_long_bytes') controller.setInputError('Message is too large for a single turn. Shorten it slightly.');
    }
    render();
  },
});

const chatView = createChatView(CHARACTERS[activeCharacterId], composer, api.base, {
  onHome: () => { void navigation.show('landing'); },
  onAbout: () => aboutModal.open(),
  onRetry: () => { void controller?.retry(); },
  onEditDraft: () => {
    controller?.stop();
    clearGlowSettleTimer();
    bgActivity = 'idle';
    wasInFlight = false;
    composer.focus();
    render();
  },
  onLoadOlder: () => { void controller?.loadOlderTurns(); },
  onReplySettled: () => {
    scheduleGlowIdle();
  },
});

async function switchActiveCharacter(nextId: CharacterId): Promise<void> {
  if (!controller || controller.resetting || nextId === activeCharacterId) return;
  const previousDraft = composer.value();
  activeCharacterId = nextId;
  settings.setActiveCharacter(nextId);
  applyCharacterTheme(nextId);
  artwork.setCharacter(nextId);
  composer.setValue(controller.getDraft(nextId));
  clearGlowSettleTimer();
  bgActivity = 'idle';
  wasInFlight = false;

  const state = await controller.switchCharacter(nextId, previousDraft);
  if (controller.characterId !== nextId) return;
  lastTurnCount = state?.meta.turnCount ?? 0;
  composer.setValue(controller.getDraft(nextId));
  render();
  if (!chatView.element.hidden) {
    chatView.scrollToBottom();
    composer.focus();
  }
}

const characterModal = createCharacterModal(api.base, {
  onSelect: nextId => { void switchActiveCharacter(nextId); },
  onClose: () => {
    if (!chatView.element.hidden) composer.focus();
  },
});

const resetModal = createResetModal({
  onConfirm: () => {
    if (controller?.resetting) return;
    const epoch = ++entryEpoch;
    composer.setValue('');
    clearGlowSettleTimer();
    bgActivity = 'idle';
    wasInFlight = false;
    lastTurnCount = 0;
    warning = '';
    fatal = '';
    void controller?.reset().finally(() => {
      if (epoch === entryEpoch) {
        historyReady = true;
        render();
      }
    });
  },
  onClose: () => {
    if (!chatView.element.hidden) composer.focus();
  },
});

const aboutModal = createAboutModal();

app.append(chatView.ambience, landingView.element, chatView.element, characterModal.dialog, resetModal.dialog, aboutModal.dialog);

const viewTransitions = createViewTransitions({
  app,
  landing: landingView.element,
  chat: chatView.element,
  onCancelArtwork: artwork.cancelMotion,
  onBeforeAnimate(to) {
    app.classList.toggle('is-chat', to === 'chat');
    if (to === 'landing') composer.closeMenu();
    render();
    if (to === 'chat') {
      composer.resize();
      chatView.scrollToBottom();
    }
  },
});

const navigation = new Navigation(viewTransitions, {
  prepare(view) {
    landingView.element.hidden = view === 'chat';
    chatView.element.hidden = view === 'landing';
    app.classList.toggle('is-chat', view === 'chat');
    if (view === 'landing') composer.closeMenu();
    render();
  },
  reveal(view) {
    if (view === 'chat') {
      chatView.element.hidden = false;
      composer.resize();
      chatView.scrollToBottom();
      if (!aboutModal.dialog.open && !resetModal.dialog.open && !characterModal.dialog.open) composer.focus();
      return;
    }
    landingView.element.hidden = false;
    if (!aboutModal.dialog.open && !resetModal.dialog.open && !characterModal.dialog.open) landingView.focusPrimary();
  },
});

function canSendMessage(): boolean {
  return (
    !!api.base &&
    !!controller?.state &&
    !controller.resetting &&
    !controller.switching &&
    !fatal &&
    navigator.onLine &&
    (!controller.pending || controller.pending.status === 'failed')
  );
}

function render(): void {
  const c = controller;
  const characterId = c?.characterId ?? activeCharacterId;
  const character = CHARACTERS[characterId];
  const state = c?.state ?? null;
  const pending = c?.pending ?? null;
  const inFlight = !!pending && pending.status !== 'failed';
  const turnCount = state?.meta.turnCount ?? 0;

  if (inFlight) {
    clearGlowSettleTimer();
    bgActivity = 'active';
  } else if (wasInFlight) {
    // Only enter 'settling' when a reply actually arrived; failures/aborts ease right back to idle.
    clearGlowSettleTimer();
    bgActivity = turnCount > lastTurnCount ? 'settling' : 'idle';
  }
  wasInFlight = inFlight;
  lastTurnCount = turnCount;

  landingView.update({
    character,
    label: landingAction(state),
    ready: historyReady,
    disabled: !historyReady || !!c?.resetting || !!c?.switching || (!state && !fatal),
    fatal,
  });

  chatView.setBackgroundGlow(moodGlowFromState(c?.activeMood, characterId), bgActivity);

  chatView.update({
    character,
    state,
    pending,
    sleepNotice: c?.sleepNotice ?? null,
    hasOlderTurns: c?.hasOlderTurns ?? false,
    loadingOlder: c?.loadingOlder ?? false,
    error: c?.error ?? '',
    online: navigator.onLine,
    resetting: !!c?.resetting || !!c?.switching,
  });

  const composerError = pending?.status === 'failed' && c?.errorKind === 'request' ? '' : (c?.error ?? '');

  composer.update({
    characterName: character.displayName,
    disabled: !!c?.resetting || !!c?.switching,
    canSend: canSendMessage(),
    inFlight,
    statusText: fatal || composerError || backendWarning || warning,
  });
}

const onStorage = (event: StorageEvent) => {
  if (event.key === SETTINGS_KEY || event.key === null) composer.refreshOptions();
};
const onResize = () => composer.resize();
const onNetworkChange = () => render();
const onPageHide = (event: PageTransitionEvent) => {
  entryEpoch++;
  clearGlowSettleTimer();
  controller?.abort();
  storage.close();
  if (!event.persisted) {
    tabs?.close();
    tabs = null;
    turnstile.dispose();
    viewTransitions.dispose();
    artwork.dispose();
    chatView.dispose();
    composer.dispose();
    characterModal.dispose();
    aboutModal.dispose();
    resetModal.dispose();
    window.removeEventListener('storage', onStorage);
    window.removeEventListener('resize', onResize);
    window.removeEventListener('offline', onNetworkChange);
    window.removeEventListener('online', onNetworkChange);
    window.removeEventListener('pagehide', onPageHide);
    window.removeEventListener('pageshow', onPageShow);
  }
};
const onPageShow = (event: PageTransitionEvent) => {
  if (!event.persisted || !controller) return;
  const epoch = entryEpoch;
  historyReady = false;
  void controller.initialize(activeCharacterId)
    .then(() => {
      if (epoch !== entryEpoch) return;
      fatal = '';
      lastTurnCount = controller?.state?.meta.turnCount ?? 0;
      void navigation.show(initialViewForState(controller?.state ?? null), { instant: true });
    })
    .catch(() => {
      if (epoch !== entryEpoch) return;
      fatal = 'Local data could not be opened. Open the options menu or send "reset yourself" to clear local data.';
      void navigation.show('landing', { instant: true });
    })
    .finally(() => {
      if (epoch === entryEpoch) {
        historyReady = true;
        render();
      }
    });
};

window.addEventListener('storage', onStorage);
window.addEventListener('resize', onResize);
window.addEventListener('offline', onNetworkChange);
window.addEventListener('online', onNetworkChange);
window.addEventListener('pagehide', onPageHide);
window.addEventListener('pageshow', onPageShow);

const initialEntry = entryEpoch;
try {
  tabs = new MultiTab(notice => { void controller?.notice(notice); });
  controller = new Controller({
    storage,
    api,
    tabs,
    initialCharacterId: activeCharacterId,
    changed: render,
    onDraftRestored: draft => {
      if (!composer.value().trim()) composer.setValue(draft);
    },
    descriptions: () => settings.descriptions,
  });
  await controller.initialize(activeCharacterId);
  if (initialEntry === entryEpoch) {
    historyReady = true;
    lastTurnCount = controller.state?.meta.turnCount ?? 0;
    await navigation.show(initialViewForState(controller.state), { instant: true });
    render();
  }
  if (initialEntry === entryEpoch && navigator.storage?.estimate) {
    const estimate = await navigator.storage.estimate().catch((): StorageEstimate => ({}));
    if (initialEntry === entryEpoch && (estimate.usage ?? 0) >= LIMITS.STORAGE_WARNING_BYTES) {
      warning = 'Browser storage is getting large. History remains until you reset or clear browser data.';
      render();
    }
  }
} catch {
  if (initialEntry === entryEpoch) {
    fatal = controller
      ? 'Local data could not be opened. Open the options menu or send "reset yourself" to clear local data.'
      : 'Use a current browser with IndexedDB, Web Locks and BroadcastChannel enabled.';
    if (!controller) landingView.enterButton.disabled = true;
  }
} finally {
  if (initialEntry === entryEpoch) {
    historyReady = true;
    render();
  }
}
