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
  cancelMotion: () => void;
  dispose: () => void;
};

/**
 * Landing-only character portrait using viewport-appropriate Cloudflare WebP derivatives.
 * Chat uses lightweight environmental ambience + optional supporting scene art instead
 * of keeping a heavy blurred 3000px character image behind scrolling messages.
 */
export function createLandingArtwork(slot: HTMLElement, apiBase: URL | null): LandingArtwork {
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

  const cancelMotion = () => {
    activeAnimation?.cancel();
    activeAnimation = undefined;
  };
  const onReducedChange = () => cancelMotion();
  reduced.addEventListener('change', onReducedChange);

  image.onload = async () => {
    try {
      await image.decode();
      surface.classList.add('is-ready');
      slot.classList.add('is-ready');
      if (!reduced.matches) {
        activeAnimation = surface.animate(
          [{ opacity: 0 }, { opacity: 1 }],
          { duration: 280, easing: 'ease-out' },
        );
      }
    } catch {
      image.hidden = true;
    }
  };
  image.onerror = () => {
    cancelMotion();
    image.hidden = true;
  };

  const url = characterArtUrl(apiBase, selectCharacterArtSize());
  if (url) image.src = url;
  else image.hidden = true;

  return {
    surface,
    image,
    cancelMotion,
    dispose() {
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
