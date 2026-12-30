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

export function sleepInterval(seed: string, bedtimeDate: Date): { start: Date; wake: Date } {
  const key = localDateKey(bedtimeDate);
  const start = new Date(bedtimeDate.getFullYear(), bedtimeDate.getMonth(), bedtimeDate.getDate(), 23, jitter(seed, key, 'bed'));
  const wake = new Date(bedtimeDate.getFullYear(), bedtimeDate.getMonth(), bedtimeDate.getDate() + 1, 8, 30 + jitter(seed, key, 'wake'));
  return { start, wake };
}

export function sleepState(
  seed: string,
  now: Date,
  awakeUntil: string | null = null,
): { asleep: boolean; justWoke: boolean; forcedAwake: boolean } {
  const awakeUntilMs = awakeUntil ? Date.parse(awakeUntil) : Number.NaN;
  if (Number.isFinite(awakeUntilMs) && now.getTime() < awakeUntilMs) {
    return { asleep: false, justWoke: false, forcedAwake: true };
  }
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const intervals = [sleepInterval(seed, yesterday), sleepInterval(seed, now)];
  return {
    asleep: intervals.some(i => now >= i.start && now < i.wake),
    justWoke: intervals.some(i => now >= i.wake && now.getTime() - i.wake.getTime() < LIMITS.JUST_WOKE_WINDOW_MINUTES * 60_000),
    forcedAwake: false,
  };
}

export function sleepStatusMessage(attempt: number): string {
  if (attempt <= 2) return 'Mikiru is asleep right now.';
  if (attempt === 3) return 'Mikiru is still asleep.';
  return 'Mikiru is asleep — one more message might wake her.';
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
