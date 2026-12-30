import { DEFAULT_CHARACTER_ID, type CharacterId } from '../shared/characters.ts';
import { characterArtUrl, sceneArtUrl } from './api.ts';

function selectCharacterArtSize(): 'sm' | 'md' | 'lg' {
  const maxEdge = Math.max(window.innerWidth || 1024, window.innerHeight || 768) * Math.min(window.devicePixelRatio || 1, 2);
  if (maxEdge <= 720) return 'sm';
  if (maxEdge <= 1360) return 'md';
  return 'lg';
}

type LandingArtwork = {
  surface: HTMLDivElement;
  image: HTMLImageElement;
  setCharacter: (characterId: CharacterId) => void;
  cancelMotion: () => void;
  dispose: () => void;
};

/**
 * Landing-only character portrait using viewport-appropriate Cloudflare WebP derivatives.
 * Chat uses lightweight environmental ambience + optional supporting scene art instead
 * of keeping a heavy blurred character image behind scrolling messages.
 */
export function createLandingArtwork(
  slot: HTMLElement,
  apiBase: URL | null,
  initialCharacterId: CharacterId = DEFAULT_CHARACTER_ID,
): LandingArtwork {
  const surface = document.createElement('div');
  surface.className = 'artwork';
  surface.setAttribute('aria-hidden', 'true');

  const image = document.createElement('img');
  image.className = 'portrait';
  image.alt = '';
  image.draggable = false;
  image.crossOrigin = 'anonymous';
  image.decoding = 'async';
  image.fetchPriority = 'high';
  surface.append(image);
  slot.append(surface);

  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let activeAnimation: Animation | undefined;
  let loadEpoch = 0;
  let currentCharacterId: CharacterId | null = null;

  const cancelMotion = () => {
    activeAnimation?.cancel();
    activeAnimation = undefined;
  };
  const onReducedChange = () => cancelMotion();
  reduced.addEventListener('change', onReducedChange);

  const loadCharacter = (characterId: CharacterId) => {
    if (currentCharacterId === characterId) return;
    currentCharacterId = characterId;
    const epoch = ++loadEpoch;
    cancelMotion();
    surface.classList.remove('is-ready');
    slot.classList.remove('is-ready');

    const url = characterArtUrl(apiBase, selectCharacterArtSize(), characterId);
    if (!url) {
      image.hidden = true;
      return;
    }
    image.hidden = false;
    image.onload = async () => {
      if (epoch !== loadEpoch) return;
      try {
        await image.decode();
        if (epoch !== loadEpoch) return;
        surface.classList.add('is-ready');
        slot.classList.add('is-ready');
        if (!reduced.matches) {
          activeAnimation = surface.animate(
            [{ opacity: 0 }, { opacity: 1 }],
            { duration: 280, easing: 'ease-out' },
          );
        }
      } catch {
        if (epoch === loadEpoch) image.hidden = true;
      }
    };
    image.onerror = () => {
      if (epoch !== loadEpoch) return;
      cancelMotion();
      image.hidden = true;
    };
    image.src = url;
  };

  loadCharacter(initialCharacterId);

  return {
    surface,
    image,
    setCharacter: loadCharacter,
    cancelMotion,
    dispose() {
      loadEpoch++;
      cancelMotion();
      reduced.removeEventListener('change', onReducedChange);
    },
  };
}

/**
 * Optional supporting scene artwork loader for Chat ambience.
 * Gracefully hides when optional scene art has not been provided in `.private/`.
 */
export function attachOptionalSceneArt(container: HTMLElement, apiBase: URL | null, name = 'backdrop'): HTMLImageElement {
  const img = document.createElement('img');
  img.className = 'ambience-scene-art';
  img.alt = '';
  img.draggable = false;
  img.crossOrigin = 'anonymous';
  img.decoding = 'async';
  img.loading = 'lazy';
  img.hidden = true;
  img.onload = async () => {
    try {
      await img.decode();
      img.hidden = false;
      container.classList.add('has-scene-art');
    } catch {
      img.hidden = true;
    }
  };
  img.onerror = () => {
    img.hidden = true;
    container.classList.remove('has-scene-art');
  };
  container.append(img);
  const url = sceneArtUrl(apiBase, name);
  if (url) img.src = url;
  return img;
}
