import { DEFAULT_CHARACTER_ID, isCharacterId, type CharacterId } from '../shared/characters.ts';

export type Notice = { type: 'commit' | 'reset'; characterId?: CharacterId };

export class MultiTab {
  private readonly onNotice: (notice: Notice) => void;
  private readonly channel: BroadcastChannel;

  constructor(onNotice: (notice: Notice) => void) {
    this.onNotice = onNotice;
    if (!navigator.locks || !globalThis.BroadcastChannel) throw new Error('BROWSER_COORDINATION_UNAVAILABLE');
    this.channel = new BroadcastChannel('mikiru:browser');
    this.channel.onmessage = (event: MessageEvent<unknown>) => {
      const data = event.data;
      if (!data || typeof data !== 'object' || !('type' in data)) return;
      const keys = Object.keys(data);
      if (keys.length > 2 || !keys.every(k => k === 'type' || k === 'characterId')) return;
      const rawType = (data as { type?: unknown }).type;
      if (rawType !== 'commit' && rawType !== 'reset') return;
      const rawChar = (data as { characterId?: unknown }).characterId;
      if (rawChar !== undefined && !isCharacterId(rawChar)) return;
      this.onNotice(rawChar ? { type: rawType, characterId: rawChar } : { type: rawType });
    };
  }

  async exclusive<T>(signal: AbortSignal, work: () => Promise<T>, characterId: CharacterId = DEFAULT_CHARACTER_ID): Promise<T> {
    return await navigator.locks.request(`mikiru:generation:${characterId}`, { mode: 'exclusive', signal }, work);
  }

  async resetExclusive<T>(work: () => Promise<T>, characterId: CharacterId = DEFAULT_CHARACTER_ID): Promise<T> {
    // Separate from generation: reset remains available during slow inference.
    return await navigator.locks.request(`mikiru:reset:${characterId}`, { mode: 'exclusive' }, work);
  }

  broadcast(notice: Notice): void {
    this.channel.postMessage(notice);
  }

  close(): void {
    this.channel.onmessage = null;
    this.channel.close();
  }
}
