import { useSyncExternalStore } from 'react';

import type { GoalSyncMetadata } from '@/shared/types';
import { getHubStorageKey } from '@/shared/utils';

// Account-scoped state lets sidebar rows reflect Goals inspected by the open conversation.
const knownStatuses = new Map<string,string>();
// Goal identity survives an unknown observation; lifecycle state remains separately uncertain.
const confirmedGoalPresence = new Map<string,boolean>();
// Subscribe without polling every sidebar row or creating cold provider runtimes.
const listeners = new Set<()=>void>();
/** Sidebar uses the latest observed native Goal state; unknown sessions are not inferred as running. */
export function useObservedGoalStatus(sessionId:string):string|undefined {
  const key=`${getHubStorageKey('goal-status')}:${sessionId}`;
  return useSyncExternalStore(listener=>{listeners.add(listener);return()=>{listeners.delete(listener);};},()=>knownStatuses.get(key),()=>undefined);
}

/** Chat Goal banner publishes only successfully read native state, scoped to its original account. */
export function updateObservedGoalStatus(key:string,next:string):void {
  const presence = Boolean(next && next !== 'complete' && next !== 'unknown' && next !== 'none');
  const changed = knownStatuses.get(key)!==next || confirmedGoalPresence.get(key)!==presence;
  knownStatuses.set(key,next);confirmedGoalPresence.set(key,presence);
  if(changed)listeners.forEach(listener=>listener());
}

// Inventory observations are independent from transcript bodies and native RPCs.
const metadata = new Map<string, GoalSyncMetadata>();
/** The open Goal card uses passive Hub observations while its detailed native read is pending. */
export function useObservedGoalMetadata(sessionId: string): GoalSyncMetadata | undefined {
  const key = `${getHubStorageKey('goal-status')}:${sessionId}`;
  return useSyncExternalStore(listener=>{listeners.add(listener);return()=>{listeners.delete(listener);};},()=>metadata.get(key),()=>undefined);
}
/** Global Active polling publishes compact Goal observations without downloading history. */
export function updateObservedGoalMetadata(sessionId: string, value: GoalSyncMetadata): void {
  const key = `${getHubStorageKey('goal-status')}:${sessionId}`;
  if (JSON.stringify(metadata.get(key)) === JSON.stringify(value)) return;
  metadata.set(key, value);
  if (value.state !== 'unknown') confirmedGoalPresence.set(key, value.state !== 'none' && value.state !== 'complete');
  knownStatuses.set(key, value.state === 'unknown' || value.state === 'none' ? '' : value.state);
  listeners.forEach(listener=>listener());
}

/** Sidebar retains its Goal marker through unknown polls; confirmed absence/completion clears it. */
export function useObservedGoalPresence(sessionId: string): boolean {
  const key = `${getHubStorageKey('goal-status')}:${sessionId}`;
  return useSyncExternalStore(listener=>{listeners.add(listener);return()=>{listeners.delete(listener);};},()=>confirmedGoalPresence.get(key) ?? false,()=>false);
}
