import { DEFAULT_CHARACTER_ID, isCharacterId, type CharacterId } from '../shared/characters.ts';

const KEY = 'mikiru.settings';
const ACTIVE_CHARACTER_KEY = 'mikiru.character';
type SettingsStorage = Pick<globalThis.Storage, 'getItem' | 'setItem'>;

// UI preferences are separate from committed character state and transcript.
export class Settings {
  private readonly storage: SettingsStorage;

  constructor(storage: SettingsStorage) {
    this.storage = storage;
  }

  get descriptions(): boolean {
    try {
      const value: unknown = JSON.parse(this.storage.getItem(KEY) ?? 'null');
      return typeof value === 'object' && value !== null && 'descriptions' in value && value.descriptions === true;
    } catch {
      return false;
    }
  }

  setDescriptions(value: boolean): boolean {
    try {
      this.storage.setItem(KEY, JSON.stringify({ descriptions: value }));
      return true;
    } catch {
      return false;
    }
  }

  get activeCharacter(): CharacterId {
    try {
      const raw = this.storage.getItem(ACTIVE_CHARACTER_KEY);
      return isCharacterId(raw) ? raw : DEFAULT_CHARACTER_ID;
    } catch {
      return DEFAULT_CHARACTER_ID;
    }
  }

  setActiveCharacter(characterId: CharacterId): boolean {
    try {
      this.storage.setItem(ACTIVE_CHARACTER_KEY, characterId);
      return true;
    } catch {
      return false;
    }
  }
}

export const SETTINGS_KEY = KEY;
export const CHARACTER_KEY = ACTIVE_CHARACTER_KEY;
