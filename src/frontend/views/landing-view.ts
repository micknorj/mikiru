import type { CharacterProfile } from '../../shared/characters.ts';
import { button, node } from './dom.ts';

type LandingView = {
  element: HTMLElement;
  artSlot: HTMLDivElement;
  enterButton: HTMLButtonElement;
  update(options: {
    character: CharacterProfile;
    label: string;
    ready: boolean;
    disabled: boolean;
    fatal: string;
  }): void;
  focusPrimary(): void;
};

export function createLandingView(
  initialCharacter: CharacterProfile,
  handlers: { onEnter: () => void; onAbout: () => void },
): LandingView {
  const element = node('section', 'landing');
  element.setAttribute('aria-label', initialCharacter.displayName);

  const intro = node('div', 'intro');
  const title = node('h1', 'brand landing-title', initialCharacter.landingTitle);
  intro.append(title);

  const actions = node('div', 'landing-actions');
  const enterButton = button('primary', 'Start chatting');
  enterButton.disabled = true;
  enterButton.style.visibility = 'hidden';
  enterButton.setAttribute('aria-busy', 'true');
  const aboutButton = button('secondary', 'About');
  actions.append(enterButton, aboutButton);

  const errorLine = node('p', 'status landing-error');
  errorLine.setAttribute('role', 'alert');
  errorLine.hidden = true;

  intro.append(actions, errorLine);

  const artRegion = node('div', 'art-region');
  const artSlot = node('div', 'art-slot');
  artRegion.append(artSlot);

  element.append(intro, artRegion);

  enterButton.onclick = handlers.onEnter;
  aboutButton.onclick = handlers.onAbout;

  return {
    element,
    artSlot,
    enterButton,
    update({ character, label, ready, disabled, fatal }) {
      element.setAttribute('aria-label', character.displayName);
      title.textContent = character.landingTitle;
      enterButton.textContent = label;
      enterButton.style.visibility = ready ? '' : 'hidden';
      enterButton.setAttribute('aria-busy', String(!ready));
      enterButton.disabled = disabled;
      errorLine.textContent = fatal;
      errorLine.hidden = !fatal;
    },
    focusPrimary() {
      enterButton.focus({ preventScroll: true });
    },
  };
}
