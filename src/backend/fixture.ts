import type { Provider } from './provider.ts';

// Synthetic technical fixture; never selected by a real deployment entry.
export const fixtureProvider: Provider = {
  async complete(input) {
    if (input.kind !== 'turn') {
      return { text: JSON.stringify({ memoryOps: [] }) };
    }
    const reply = input.descriptions
      ? '[Local fixture · Scene Detail On] She tilts her head slightly in the quiet evening light, tapping the edge of the desk once before answering. The technical chat flow is working with scene cues enabled.'
      : '[Local fixture] The technical chat flow is working.';
    return {
      text: JSON.stringify({
        reply,
        memoryOps: [],
        relationshipDelta: { familiarity: 0, trust: 0, closeness: 0, significance: 'routine' },
        moodDelta: { positive: 0, irritation: 0, sadness: 0, embarrassment: 0, concern: 0, jealousy: 0, suspicion: 0 },
      }),
    };
  },
};
