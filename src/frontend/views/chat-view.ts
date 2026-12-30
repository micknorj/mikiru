import type { CharacterProfile } from '../../shared/characters.ts';
import type { CommittedTurn, Snapshot } from '../../shared/contracts.ts';
import type { MoodGlowPalette } from '../../shared/mood-tint.ts';
import type { PendingMessage, PendingStatus, SleepNotice } from '../pending.ts';
import { attachOptionalSceneArt } from '../artwork.ts';
import type { Composer } from './composer.ts';
import { button, node, svgIcon } from './dom.ts';

export type BackgroundActivity = 'idle' | 'active' | 'settling';

const SVG_NS = 'http://www.w3.org/2000/svg';

const ACTIVITY_PLAYBACK_RATE: Record<BackgroundActivity, number> = {
  idle: 1,
  active: 2.15,
  settling: 1.25,
};

// Margin-only starlight pinpoints (outer left, outer right, and quiet top band — clear of center reading column).
const STAR_GROUPS: ReadonlyArray<{
  className: string;
  stars: ReadonlyArray<{ cx: number; cy: number; r: number; accent?: boolean }>;
}> = [
  {
    className: 'star-group star-group-a',
    stars: [
      { cx: 48, cy: 112, r: 1.2 },
      { cx: 132, cy: 268, r: 1.0 },
      { cx: 82, cy: 520, r: 1.3, accent: true },
      { cx: 158, cy: 760, r: 1.0 },
      { cx: 886, cy: 146, r: 1.2 },
      { cx: 942, cy: 412, r: 1.1 },
      { cx: 862, cy: 694, r: 1.2 },
    ],
  },
  {
    className: 'star-group star-group-b',
    stars: [
      { cx: 96, cy: 192, r: 1.0 },
      { cx: 42, cy: 384, r: 1.2 },
      { cx: 124, cy: 642, r: 1.1 },
      { cx: 342, cy: 64, r: 1.0 },
      { cx: 928, cy: 248, r: 1.3, accent: true },
      { cx: 848, cy: 548, r: 1.0 },
      { cx: 936, cy: 836, r: 1.2 },
    ],
  },
  {
    className: 'star-group star-group-c',
    stars: [
      { cx: 152, cy: 88, r: 1.1 },
      { cx: 68, cy: 718, r: 1.1 },
      { cx: 108, cy: 884, r: 1.0 },
      { cx: 668, cy: 58, r: 1.0 },
      { cx: 836, cy: 96, r: 1.1 },
      { cx: 956, cy: 626, r: 1.1 },
      { cx: 874, cy: 892, r: 1.3, accent: true },
    ],
  },
];

// Whisper-soft outer-margin dust motes (pure CSS translate3d + opacity, zero main-thread RAF).
const EDGE_MOTES: ReadonlyArray<{ left: string; top: string; size: number; duration: number; delay: number }> = [
  { left: '5%', top: '76%', size: 8, duration: 24, delay: -4 },
  { left: '11%', top: '54%', size: 6, duration: 28, delay: -12 },
  { left: '8%', top: '32%', size: 7, duration: 22, delay: -8 },
  { left: '14%', top: '86%', size: 5, duration: 26, delay: -17 },
  { left: '87%', top: '72%', size: 8, duration: 25, delay: -6 },
  { left: '93%', top: '48%', size: 6, duration: 29, delay: -15 },
  { left: '89%', top: '28%', size: 7, duration: 21, delay: -10 },
  { left: '94%', top: '82%', size: 6, duration: 27, delay: -2 },
  { left: '84%', top: '18%', size: 5, duration: 31, delay: -19 },
];

const TWILIGHT_LENS_ORBS = [
  'ambience-orb ambience-orb-1',
  'ambience-orb ambience-orb-2',
  'ambience-orb ambience-orb-3',
  'ambience-orb ambience-orb-4',
] as const;

/**
 * Feather-light GPU-composited Twilight Lens Waves backdrop (refined Glow 08):
 * deeply feathered atmospheric perimeter waves (zero spinning circles, zero sharp ring lines,
 * zero <canvas>, zero main-thread RAF; strictly 2 top/bottom glows on mobile).
 */
function buildTwilightLensBackdrop(apiBase: URL | null): HTMLDivElement {
  const ambience = node('div', 'chat-ambience');
  ambience.setAttribute('aria-hidden', 'true');
  ambience.dataset.bgActivity = 'idle';
  ambience.dataset.moodTone = 'baseline';

  const orbsStage = node('div', 'ambience-orbs');
  for (const cls of TWILIGHT_LENS_ORBS) {
    const orb = node('div', cls);
    const core = node('div', 'orb-lens-core');
    const wave = node('div', 'orb-lens-wave');
    orb.append(core, wave);
    orbsStage.append(orb);
  }

  // Polychromatic mood-tinted twilight lenses that swell on send & exhale on settle.
  const moodWrap = node('div', 'ambience-mood-wrap');
  const moodOrbA = node('div', 'ambience-mood-orb ambience-mood-orb-a');
  const moodOrbB = node('div', 'ambience-mood-orb ambience-mood-orb-b');
  moodWrap.append(moodOrbA, moodOrbB);

  const centerVignette = node('div', 'ambience-center-vignette');

  const starsSvg = document.createElementNS(SVG_NS, 'svg');
  starsSvg.setAttribute('class', 'ambience-stars');
  starsSvg.setAttribute('viewBox', '0 0 1000 1000');
  starsSvg.setAttribute('preserveAspectRatio', 'xMidYMid slice');
  starsSvg.setAttribute('aria-hidden', 'true');
  starsSvg.setAttribute('focusable', 'false');

  for (const group of STAR_GROUPS) {
    const g = document.createElementNS(SVG_NS, 'g');
    g.setAttribute('class', group.className);
    for (const star of group.stars) {
      const c = document.createElementNS(SVG_NS, 'circle');
      c.setAttribute('cx', String(star.cx));
      c.setAttribute('cy', String(star.cy));
      c.setAttribute('r', String(star.r));
      if (star.accent) c.setAttribute('class', 'star-accent');
      g.append(c);
    }
    starsSvg.append(g);
  }

  const motesWrap = node('div', 'ambience-motes');
  for (const m of EDGE_MOTES) {
    const mote = node('span', 'ambience-mote');
    mote.style.left = m.left;
    mote.style.top = m.top;
    mote.style.width = `${m.size}px`;
    mote.style.height = `${m.size}px`;
    mote.style.animationDuration = `${m.duration}s`;
    mote.style.animationDelay = `${m.delay}s`;
    motesWrap.append(mote);
  }

  ambience.append(orbsStage, moodWrap, centerVignette, starsSvg, motesWrap);
  attachOptionalSceneArt(ambience, apiBase, 'backdrop');
  return ambience;
}

function statusLabelForPending(status: Exclude<PendingStatus, 'failed'>, characterName: string): string {
  switch (status) {
    case 'waiting_for_lock':
      return 'Waiting for another tab…';
    case 'compacting':
      return 'Organizing memory…';
    case 'sending':
      return `${characterName} is typing…`;
  }
}

function createMessageRow(
  role: 'user' | 'assistant',
  speaker: string,
  text: string,
  timestamp: string,
  extraClass = '',
  read = false,
): HTMLElement {
  const row = node('article', `message ${role === 'user' ? 'user-message' : 'mikiru-message'}${extraClass ? ` ${extraClass}` : ''}`);
  const header = node('div', 'message-meta');
  header.append(node('strong', 'message-speaker', speaker));
  const time = node('time', 'message-time', new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
  time.dateTime = timestamp;
  time.title = new Date(timestamp).toLocaleString();
  header.append(time);
  if (read) header.append(node('span', 'read-state', 'Read'));

  const body = node('div', 'message-body');
  body.append(node('p', 'message-text', text));
  row.append(header, body);
  return row;
}

function createTypingRow(label: string): { row: HTMLDivElement; labelEl: HTMLSpanElement } {
  const row = node('div', 'typing-row');
  row.setAttribute('role', 'status');
  row.setAttribute('aria-live', 'polite');

  const indicator = node('p', 'typing-indicator');
  const dots = node('span', 'typing-dots');
  dots.setAttribute('aria-hidden', 'true');
  dots.append(
    node('span', 'typing-dot typing-dot-1'),
    node('span', 'typing-dot typing-dot-2'),
    node('span', 'typing-dot typing-dot-3'),
  );
  const labelEl = node('span', 'typing-status-label', label);
  indicator.append(dots, labelEl);
  row.append(indicator);
  return { row, labelEl };
}

function createFailedReplyRow(handlers: { onRetry: () => void; onEditDraft: () => void }): {
  row: HTMLElement;
  messageEl: HTMLParagraphElement;
  retryBtn: HTMLButtonElement;
  editBtn: HTMLButtonElement;
} {
  const row = node('article', 'message failed-reply');
  row.setAttribute('aria-label', 'Reply failed');

  const body = node('div', 'message-body');
  body.append(node('span', 'failure-label', 'Reply failed'));
  const messageEl = node('p', 'message-text');
  body.append(messageEl);

  const actions = node('div', 'failed-actions');
  const retryBtn = button('retry', '');
  retryBtn.setAttribute('aria-label', 'Retry message');
  retryBtn.title = 'Retry message';
  retryBtn.append(svgIcon('', '0 0 24 24', [
    ['path', { d: 'M20 7v5h-5M19.2 12a7.2 7.2 0 1 0-1.6 4.5' }],
  ]));
  retryBtn.onclick = handlers.onRetry;

  const editBtn = button('secondary edit-draft', 'Edit draft');
  editBtn.setAttribute('aria-label', 'Edit draft');
  editBtn.onclick = handlers.onEditDraft;

  actions.append(retryBtn, editBtn);
  row.append(body, actions);
  return { row, messageEl, retryBtn, editBtn };
}

type ChatView = {
  element: HTMLElement;
  ambience: HTMLDivElement;
  scrollToBottom(): void;
  setBackgroundGlow(glow: MoodGlowPalette, activity: BackgroundActivity): void;
  dispose(): void;
  update(options: {
    character: CharacterProfile;
    state: Snapshot | null;
    pending: PendingMessage | null;
    sleepNotice: SleepNotice | null;
    hasOlderTurns: boolean;
    loadingOlder: boolean;
    error: string;
    online: boolean;
    resetting: boolean;
  }): void;
};

const REPLY_REVEAL_MS = 320;

export function createChatView(
  initialCharacter: CharacterProfile,
  composer: Composer,
  apiBase: URL | null,
  handlers: {
    onHome: () => void;
    onAbout: () => void;
    onRetry: () => void;
    onEditDraft: () => void;
    onLoadOlder: () => void;
    onReplySettled: () => void;
  },
): ChatView {
  const element = node('section', 'chat');
  element.hidden = true;

  const ambience = buildTwilightLensBackdrop(apiBase);

  const syncVisibility = () => {
    document.documentElement.dataset.pageHidden = document.hidden ? 'true' : 'false';
  };
  syncVisibility();
  document.addEventListener('visibilitychange', syncVisibility);

  const header = node('header', 'chat-header');
  const titleHeading = node('h1');
  const home = button('brand brand-home', initialCharacter.displayName);
  home.setAttribute('aria-label', `${initialCharacter.displayName} Home`);
  home.onclick = handlers.onHome;
  titleHeading.append(home);

  const headerActions = node('div', 'header-actions');
  const offline = node('span', 'offline', 'Offline');
  offline.hidden = navigator.onLine;
  const infoButton = button('information-button', '');
  infoButton.setAttribute('aria-label', 'About Mikiru');
  infoButton.append(svgIcon('', '0 0 24 24', [
    ['circle', { cx: '12', cy: '12', r: '9' }],
    ['path', { d: 'M12 11v6' }],
    ['circle', { cx: '12', cy: '7.5', r: '.8', fill: 'currentColor', stroke: 'none' }],
  ]));
  infoButton.onclick = handlers.onAbout;
  headerActions.append(offline, infoButton);
  header.append(titleHeading, headerActions);

  const transcript = node('div', 'transcript');
  transcript.setAttribute('role', 'log');
  transcript.setAttribute('aria-live', 'polite');
  transcript.setAttribute('aria-label', 'Conversation');

  const olderWrap = node('div', 'older-turns-wrap');
  const olderButton = button('secondary older-turns-button', 'Load earlier messages');
  olderButton.onclick = handlers.onLoadOlder;
  olderWrap.append(olderButton);
  olderWrap.hidden = true;

  const committedList = node('div', 'transcript-committed');
  const transientList = node('div', 'transcript-transient');

  // Centered iMessage-style sleep status text (borderless, muted 13px).
  const sleepStatus = node('p', 'sleep-notice');
  sleepStatus.setAttribute('role', 'status');
  sleepStatus.setAttribute('aria-live', 'polite');
  sleepStatus.hidden = true;

  transcript.append(olderWrap, committedList, transientList, sleepStatus);
  element.append(header, transcript, composer.element);

  let renderedInstanceKey = '';
  const committedNodes = new Map<string, [HTMLElement, HTMLElement]>();
  let committedOrder: string[] = [];

  let pendingRowId = '';
  let pendingUserNode: HTMLElement | null = null;
  let typingState: { row: HTMLDivElement; labelEl: HTMLSpanElement } | null = null;
  let failedState: { row: HTMLElement; messageEl: HTMLParagraphElement; retryBtn: HTMLButtonElement; editBtn: HTMLButtonElement } | null = null;
  let lastGlowActivity: BackgroundActivity | null = null;

  const syncLensPlaybackRate = (activity: BackgroundActivity) => {
    if (lastGlowActivity === activity) return;
    lastGlowActivity = activity;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    if (typeof ambience.getAnimations !== 'function') return;
    const rate = ACTIVITY_PLAYBACK_RATE[activity];
    for (const anim of ambience.getAnimations({ subtree: true })) {
      if (anim instanceof CSSAnimation && typeof anim.updatePlaybackRate === 'function') {
        const target = anim.effect instanceof KeyframeEffect ? anim.effect.target : null;
        if (target instanceof Element && (
          target.classList.contains('ambience-orb') ||
          target.classList.contains('orb-lens-wave') ||
          target.classList.contains('ambience-mood-orb')
        )) {
          anim.updatePlaybackRate(rate);
        }
      }
    }
  };

  const animateEntry = (el: HTMLElement, duration = 140): Animation | null => {
    if (element.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches) return null;
    return el.animate(
      [{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'translateY(0)' }],
      { duration, easing: 'ease-out' },
    );
  };

  const watchReplyReveal = (replyEl: HTMLElement) => {
    const anim = animateEntry(replyEl, REPLY_REVEAL_MS);
    if (!anim) {
      handlers.onReplySettled();
      return;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(fallback);
      handlers.onReplySettled();
    };
    const fallback = setTimeout(finish, REPLY_REVEAL_MS + 120);
    void anim.finished.then(finish, finish);
  };

  const syncCommittedTurns = (instanceKey: string, speakerName: string, turns: CommittedTurn[]) => {
    if (instanceKey !== renderedInstanceKey) {
      renderedInstanceKey = instanceKey;
      committedNodes.clear();
      committedOrder = [];
      committedList.replaceChildren();
    }

    const nextIds = turns.map(t => t.turnId);
    const sameOrder = nextIds.length === committedOrder.length && nextIds.every((id, i) => id === committedOrder[i]);
    if (sameOrder) return { appended: false, prepended: false };

    const previousScrollHeight = transcript.scrollHeight;
    const previousScrollTop = transcript.scrollTop;

    const isPureAppend = committedOrder.length > 0 &&
      nextIds.length > committedOrder.length &&
      committedOrder.every((id, i) => id === nextIds[i]);

    const prependOffset = nextIds.length - committedOrder.length;
    const isPurePrepend = committedOrder.length > 0 &&
      prependOffset > 0 &&
      committedOrder.every((id, i) => id === nextIds[i + prependOffset]);

    if (isPureAppend) {
      const fragment = document.createDocumentFragment();
      let lastReply: HTMLElement | null = null;
      for (let i = committedOrder.length; i < turns.length; i++) {
        const turn = turns[i]!;
        const pair: [HTMLElement, HTMLElement] = [
          createMessageRow('user', 'You', turn.user.text, turn.user.createdAt, '', true),
          createMessageRow('assistant', speakerName, turn.assistant.text, turn.assistant.createdAt),
        ];
        committedNodes.set(turn.turnId, pair);
        fragment.append(pair[0], pair[1]);
        lastReply = pair[1];
      }
      committedList.append(fragment);
      committedOrder = nextIds;
      if (lastReply) watchReplyReveal(lastReply);
      return { appended: true, prepended: false };
    }

    if (isPurePrepend) {
      const fragment = document.createDocumentFragment();
      for (let i = 0; i < prependOffset; i++) {
        const turn = turns[i]!;
        const pair: [HTMLElement, HTMLElement] = [
          createMessageRow('user', 'You', turn.user.text, turn.user.createdAt, '', true),
          createMessageRow('assistant', speakerName, turn.assistant.text, turn.assistant.createdAt),
        ];
        committedNodes.set(turn.turnId, pair);
        fragment.append(pair[0], pair[1]);
      }
      committedList.prepend(fragment);
      committedOrder = nextIds;
      const delta = transcript.scrollHeight - previousScrollHeight;
      if (delta > 0) transcript.scrollTop = previousScrollTop + delta;
      return { appended: false, prepended: true };
    }

    const hadNone = committedOrder.length === 0 && turns.length === 1;
    const liveIds = new Set(nextIds);
    for (const id of committedNodes.keys()) {
      if (!liveIds.has(id)) committedNodes.delete(id);
    }
    const fragment = document.createDocumentFragment();
    let newestReply: HTMLElement | null = null;
    for (const turn of turns) {
      let pair = committedNodes.get(turn.turnId);
      if (!pair) {
        pair = [
          createMessageRow('user', 'You', turn.user.text, turn.user.createdAt, '', true),
          createMessageRow('assistant', speakerName, turn.assistant.text, turn.assistant.createdAt),
        ];
        committedNodes.set(turn.turnId, pair);
      }
      fragment.append(pair[0], pair[1]);
      newestReply = pair[1];
    }
    committedList.replaceChildren(fragment);
    committedOrder = nextIds;
    if (hadNone && newestReply) watchReplyReveal(newestReply);
    return { appended: turns.length > 0, prepended: false };
  };

  const syncPending = (
    characterName: string,
    pending: PendingMessage | null,
    error: string,
    online: boolean,
    resetting: boolean,
  ) => {
    if (!pending) {
      if (pendingRowId) {
        pendingRowId = '';
        pendingUserNode = null;
        typingState = null;
        failedState = null;
        transientList.replaceChildren();
      }
      return false;
    }

    let changed = false;
    if (pending.localId !== pendingRowId) {
      pendingRowId = pending.localId;
      pendingUserNode = createMessageRow('user', 'You', pending.text, pending.createdAt, 'pending-message');
      typingState = null;
      failedState = null;
      transientList.replaceChildren(pendingUserNode);
      animateEntry(pendingUserNode);
      changed = true;
    }

    if (pending.status === 'failed') {
      if (typingState) {
        typingState.row.remove();
        typingState = null;
        changed = true;
      }
      if (!failedState) {
        failedState = createFailedReplyRow({ onRetry: handlers.onRetry, onEditDraft: handlers.onEditDraft });
        transientList.append(failedState.row);
        animateEntry(failedState.row);
        changed = true;
      }
      failedState.messageEl.textContent = error || 'The reply could not be completed. Try again.';
      failedState.retryBtn.disabled = !online || resetting;
      failedState.editBtn.disabled = resetting;
    } else {
      if (failedState) {
        failedState.row.remove();
        failedState = null;
        changed = true;
      }
      const label = statusLabelForPending(pending.status, characterName);
      if (!typingState) {
        typingState = createTypingRow(label);
        transientList.append(typingState.row);
        changed = true;
      } else if (typingState.labelEl.textContent !== label) {
        typingState.labelEl.textContent = label;
      }
    }
    return changed;
  };

  return {
    element,
    ambience,
    scrollToBottom() {
      transcript.scrollTop = transcript.scrollHeight;
    },
    setBackgroundGlow(glow, activity) {
      ambience.dataset.bgActivity = activity;
      ambience.dataset.moodTone = glow.tone;
      ambience.style.setProperty('--mood-glow-a', glow.stopA);
      ambience.style.setProperty('--mood-glow-b', glow.stopB);
      ambience.style.setProperty('--mood-glow-c', glow.stopC);
      ambience.style.setProperty('--mood-glow-intensity', String(glow.intensity));
      syncLensPlaybackRate(activity);
    },
    dispose() {
      document.removeEventListener('visibilitychange', syncVisibility);
    },
    update({ character, state, pending, sleepNotice, hasOlderTurns, loadingOlder, error, online, resetting }) {
      home.textContent = character.displayName;
      home.setAttribute('aria-label', `${character.displayName} Home`);
      offline.hidden = online;
      const nearBottom = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 96;

      olderWrap.hidden = !hasOlderTurns;
      olderButton.disabled = loadingOlder || resetting;
      olderButton.textContent = loadingOlder ? 'Loading earlier messages…' : 'Load earlier messages';

      const instanceKey = state ? `${character.id}:${state.meta.instanceId}` : `${character.id}:empty`;
      const { appended, prepended } = syncCommittedTurns(instanceKey, character.displayName, state?.turns ?? []);
      const pendingChanged = syncPending(character.displayName, pending, error, online, resetting);

      const effectiveSleepText = sleepNotice?.message ?? '';
      sleepStatus.textContent = effectiveSleepText;
      sleepStatus.hidden = !effectiveSleepText;

      if (!prepended && ((nearBottom && appended) || pendingChanged || !!effectiveSleepText)) {
        transcript.scrollTop = transcript.scrollHeight;
      }
    },
  };
}
