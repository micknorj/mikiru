import { CHARACTERS, DEFAULT_CHARACTER_ID, type CharacterId } from '../shared/characters.ts';
import { LIMITS } from '../shared/config.ts';

function localDateKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function jitter(seed: string, date: string, kind: 'bed' | 'wake'): number {
  let hash = 2166136261;
  for (const c of `${seed}:${date}:${kind}`) {
    hash ^= c.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % 11 - 5;
}

export function sleepInterval(
  seed: string,
  bedtimeDate: Date,
  characterId: CharacterId = DEFAULT_CHARACTER_ID,
): { start: Date; wake: Date } {
  const { bedHour, bedMinute, wakeHour, wakeMinute } = CHARACTERS[characterId].sleep;
  const key = localDateKey(bedtimeDate);
  const crossesMidnight = bedHour > wakeHour || (bedHour === wakeHour && bedMinute >= wakeMinute);
  const start = new Date(
    bedtimeDate.getFullYear(),
    bedtimeDate.getMonth(),
    bedtimeDate.getDate(),
    bedHour,
    bedMinute + jitter(seed, key, 'bed'),
  );
  const wake = new Date(
    bedtimeDate.getFullYear(),
    bedtimeDate.getMonth(),
    bedtimeDate.getDate() + (crossesMidnight ? 1 : 0),
    wakeHour,
    wakeMinute + jitter(seed, key, 'wake'),
  );
  return { start, wake };
}

export function sleepState(
  seed: string,
  now: Date,
  awakeUntil: string | null = null,
  characterId: CharacterId = DEFAULT_CHARACTER_ID,
): { asleep: boolean; justWoke: boolean; forcedAwake: boolean } {
  const awakeUntilMs = awakeUntil ? Date.parse(awakeUntil) : Number.NaN;
  if (Number.isFinite(awakeUntilMs) && now.getTime() < awakeUntilMs) {
    return { asleep: false, justWoke: false, forcedAwake: true };
  }
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const intervals = [
    sleepInterval(seed, yesterday, characterId),
    sleepInterval(seed, now, characterId),
    sleepInterval(seed, tomorrow, characterId),
  ];
  return {
    asleep: intervals.some(i => now >= i.start && now < i.wake),
    justWoke: intervals.some(i => now >= i.wake && now.getTime() - i.wake.getTime() < LIMITS.JUST_WOKE_WINDOW_MINUTES * 60_000),
    forcedAwake: false,
  };
}

export function sleepStatusMessage(attempt: number, characterId: CharacterId = DEFAULT_CHARACTER_ID): string {
  const name = CHARACTERS[characterId].displayName;
  if (attempt <= 2) return `${name} is asleep right now.`;
  if (attempt === 3) return `${name} is still asleep.`;
  return `${name} is asleep — one more message might wake her.`;
}

export function localTimeContext(
  now: Date,
  lastSuccessful: string | null,
  justWoke: boolean,
  wokenFromSleep = false,
) {
  const pad = (v: number) => String(v).padStart(2, '0');
  const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;
  return {
    localIso: `${localDateKey(now)}T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`,
    localWeekday: weekdays[now.getDay()]!,
    elapsedSinceLastSuccessfulConversationMs: lastSuccessful ? Math.max(0, now.getTime() - Date.parse(lastSuccessful)) : null,
    justWoke,
    wokenFromSleep,
  };
}
