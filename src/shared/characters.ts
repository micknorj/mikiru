export const CHARACTER_IDS = ['mikiru', 'marin'] as const;

export type CharacterId = (typeof CHARACTER_IDS)[number];

export const DEFAULT_CHARACTER_ID: CharacterId = 'mikiru';

export type CharacterSleepSchedule = {
  readonly bedHour: number;
  readonly bedMinute: number;
  readonly wakeHour: number;
  readonly wakeMinute: number;
};

export type CharacterProfile = {
  readonly id: CharacterId;
  readonly displayName: string;
  readonly fullName: string;
  readonly landingTitle: string;
  readonly pageTitle: string;
  readonly themeColor: string;
  readonly description: string;
  readonly sleep: CharacterSleepSchedule;
};

export const CHARACTERS: Readonly<Record<CharacterId, CharacterProfile>> = {
  mikiru: {
    id: 'mikiru',
    displayName: 'Mikiru',
    fullName: 'Mikiru',
    landingTitle: 'Mikiru.',
    pageTitle: "Mikiru · Mick's Lab",
    themeColor: '#100e13',
    description: 'Quiet, sharp, and guarded at first—warms up slowly through trust.',
    sleep: { bedHour: 23, bedMinute: 0, wakeHour: 8, wakeMinute: 30 },
  },
  marin: {
    id: 'marin',
    displayName: 'Marin',
    fullName: 'Marin Kitagawa',
    landingTitle: 'Marin.',
    pageTitle: "Marin · Mick's Lab",
    themeColor: '#120f10',
    description: 'Warm, expressive night owl into anime, cosplay, and late-night talks.',
    sleep: { bedHour: 1, bedMinute: 30, wakeHour: 9, wakeMinute: 30 },
  },
};

export function isCharacterId(value: unknown): value is CharacterId {
  return typeof value === 'string' && (CHARACTER_IDS as readonly string[]).includes(value);
}
