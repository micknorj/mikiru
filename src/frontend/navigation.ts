import type { Snapshot } from '../shared/contracts.ts';

export type View = 'landing' | 'chat';

export type TransitionOptions = {
  instant?: boolean;
};

/** Only validated current-instance committed history counts; transient attempts are RAM-only. */
function hasSavedHistory(state: Pick<Snapshot, 'meta' | 'turns'> | null): boolean {
  return !!state && (state.meta.turnCount > 0 || state.turns.length > 0);
}

export function landingAction(state: Pick<Snapshot, 'meta' | 'turns'> | null): 'Start chatting' | 'Continue chatting' {
  return hasSavedHistory(state) ? 'Continue chatting' : 'Start chatting';
}

export function initialViewForState(state: Pick<Snapshot, 'meta' | 'turns'> | null): View {
  return hasSavedHistory(state) ? 'chat' : 'landing';
}

export type ViewTransition = {
  transition(from: View, to: View, applyView: () => void, options?: TransitionOptions): Promise<boolean>;
};

/** Ephemeral view navigation. A superseded transition never reveals an obsolete view. */
export class Navigation {
  private current: View = 'landing';
  private revision = 0;
  private readonly transitions: ViewTransition;
  private readonly effects: {
    prepare: (view: View) => void;
    reveal: (view: View) => void;
  };

  constructor(
    transitions: ViewTransition,
    effects: { prepare: (view: View) => void; reveal: (view: View) => void },
  ) {
    this.transitions = transitions;
    this.effects = effects;
  }

  get view(): View {
    return this.current;
  }

  async show(next: View, options?: TransitionOptions): Promise<void> {
    const revision = ++this.revision;
    const prev = this.current;
    this.current = next;
    const completed = await this.transitions.transition(prev, next, () => this.effects.prepare(next), options);
    if (completed && revision === this.revision) this.effects.reveal(next);
  }
}
