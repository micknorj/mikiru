import type { CharacterId } from '../shared/characters.ts';
import type { MoodState, Snapshot } from '../shared/contracts.ts';

export type PendingStatus = 'waiting_for_lock' | 'compacting' | 'sending' | 'failed';

export type PendingMessage = {
  localId: string;
  characterId: CharacterId;
  instanceId: string;
  text: string;
  createdAt: string;
  descriptions: boolean;
  wokenFromSleep: boolean;
  status: PendingStatus;
  abortController: AbortController;
  previousTurnMood: MoodState;
  stagedCompaction?: Snapshot;
};

export type SleepNotice = {
  id: string;
  text: string;
  message: string;
  attempt: number;
  createdAt: string;
};

// These types have no storage serializer. Each tab's controller owns them in RAM.
