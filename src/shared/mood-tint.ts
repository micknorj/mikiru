import { DEFAULT_CHARACTER_ID, type CharacterId } from './characters.ts';
import { MOOD_BASELINE } from './config.ts';
import type { MoodState } from './contracts.ts';

type MoodChannel = keyof typeof MOOD_BASELINE;
type MoodGlowTone = 'baseline' | MoodChannel;

export type MoodGlowPalette = {
  tone: MoodGlowTone;
  intensity: number; // 0..1, always restrained (accent touch only)
  stopA: string;
  stopB: string;
  stopC: string;
};

// Subtle, restrained perimeter veil stops (accent touch only; never dominant page color).
const BASELINE_STOPS: Record<CharacterId, readonly [string, string, string]> = {
  mikiru: ['#c89b8b', '#9f7b72', '#d7b5a6'],
  marin: ['#ef919f', '#b87686', '#f6d0a3'],
};

const TONE_PALETTES: Record<MoodChannel, readonly [string, string, string]> = {
  positive: ['#e0a96d', '#d98a6c', '#e6c38d'],
  irritation: ['#c86b58', '#a64d47', '#d88b6a'],
  sadness: ['#6c86a8', '#5c6f94', '#8aa3be'],
  embarrassment: ['#d88292', '#c46c7d', '#e5a4ae'],
  concern: ['#7d9a8d', '#68827a', '#9eb6a9'],
  jealousy: ['#9974a8', '#7e5d8f', '#b894be'],
  suspicion: ['#8d8270', '#6f675c', '#afa38e'],
};

const ACTIVATION_DELTA = 8;

/**
 * Computes a subtle perimeter veil tint from the active character's decayed mood
 * at the end of the previous turn. Stays neutral at baseline and never overrides
 * the locked dark ground.
 */
export function moodGlowFromState(
  mood: MoodState | null | undefined,
  characterId: CharacterId = DEFAULT_CHARACTER_ID,
): MoodGlowPalette {
  if (!mood) {
    const [stopA, stopB, stopC] = BASELINE_STOPS[characterId];
    return { tone: 'baseline', intensity: 0.38, stopA, stopB, stopC };
  }

  let dominant: MoodGlowTone = 'baseline';
  let maxDelta = 0;

  for (const channel of Object.keys(MOOD_BASELINE) as MoodChannel[]) {
    const delta = mood[channel] - MOOD_BASELINE[channel];
    if (delta > maxDelta) {
      maxDelta = delta;
      dominant = channel;
    }
  }

  if (maxDelta < ACTIVATION_DELTA || dominant === 'baseline') {
    const [stopA, stopB, stopC] = BASELINE_STOPS[characterId];
    return { tone: 'baseline', intensity: 0.38, stopA, stopB, stopC };
  }

  const normalized = Math.min(1, (maxDelta - ACTIVATION_DELTA) / 55);
  const intensity = Math.round((0.42 + normalized * 0.38) * 100) / 100;
  const [stopA, stopB, stopC] = TONE_PALETTES[dominant];
  return { tone: dominant, intensity, stopA, stopB, stopC };
}
