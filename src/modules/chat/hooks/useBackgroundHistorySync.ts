import { useEffect } from 'react';

import type { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import { updateMessageSyncQueue } from '@/shared/utils';
import type { LLMProvider, NormalizedMessage } from '@/shared/types';

/** Cache the visible chat stream; offscreen Active history is owned by Hub sync. */
export function useBackgroundHistorySync(store: ReturnType<typeof useSessionStore>) {
  const { subscribe } = useWebSocket();
  useEffect(() => {
    // Coalesce native item snapshots as well as token deltas. A subscribe
    // replay can deliver thousands of events before the first browser paint.
    const pendingRows=new Map<string,Map<string,NormalizedMessage>>();
    const rowTimers=new Map<string,ReturnType<typeof setTimeout>>();
    const flushRows=(id:string)=>{
      clearTimeout(rowTimers.get(id));rowTimers.delete(id);
      const rows=pendingRows.get(id);pendingRows.delete(id);
      if(rows?.size&&store.isObserved(id))store.appendRealtimeBatch(id,[...rows.values()]);
    };
    const queueRow=(id:string,row:NormalizedMessage)=>{
      const rows=pendingRows.get(id)??new Map<string,NormalizedMessage>();
      const previous=rows.get(row.id);
      if(previous?.runId===row.runId&&typeof previous?.seq==='number'&&typeof row.seq==='number'&&previous.seq>row.seq)return;
      if(previous?.historyToolDetail?.revision===row.historyToolDetail?.revision&&(previous?.historyToolDetail?.version??0)>(row.historyToolDetail?.version??0))return;
      rows.set(row.id,previous?{...row,sender:row.sender??previous.sender,timestamp:previous.timestamp}:row);pendingRows.set(id,rows);
      if(!rowTimers.has(id))rowTimers.set(id,setTimeout(()=>flushRows(id),100));
    };
    const newestRuns = new Map<string, { id: string; startedAt: number }>();
    const streams = new Map<string, { text: string; provider: LLMProvider }>();
    const streamTimers = new Map<string, ReturnType<typeof setTimeout>>();
    const streamCursors = new Map<string, { run: unknown; seq: number }>();
    const flushStream = (id: string, finish = false) => {
      clearTimeout(streamTimers.get(id)); streamTimers.delete(id);
      const stream = streams.get(id);
      if (stream?.text && store.isObserved(id)) store.updateStreaming(id, stream.text, stream.provider);
      if (finish) { if (stream) store.finalizeStreaming(id); streams.delete(id); }
    };
    const unsubscribe = subscribe(event => {
      if (typeof event.sessionId !== 'string' || !store.isObserved(event.sessionId)) return;
      if (typeof event.sessionId === 'string' && typeof event.runId === 'string' && typeof event.runStartedAt === 'number') {
        const old = newestRuns.get(event.sessionId);
        if (old && old.id !== event.runId && old.startedAt >= event.runStartedAt) return;
        newestRuns.set(event.sessionId, { id: event.runId, startedAt: event.runStartedAt });
      }

      if (typeof event.sessionId === 'string' && event.kind === 'stream_delta') {
        const id = event.sessionId;
        const previous = streamCursors.get(id);
        if (typeof event.seq === 'number') {
          if (previous && previous.run === event.runId && previous.seq >= event.seq) return;
          if (previous && previous.run !== event.runId) streams.delete(id);
          streamCursors.set(id, { run: event.runId, seq: event.seq });
        }
        const stream = streams.get(id) ?? { text: '', provider: (event.provider ?? 'claude') as LLMProvider };
        stream.text += typeof event.content === 'string' ? event.content : '';
        streams.set(id, stream);
        if (!streamTimers.has(id)) streamTimers.set(id, setTimeout(() => flushStream(id), 100));
        return;
      }
      if(event.kind==='history_reverted'||event.kind==='history_truncated'){clearTimeout(rowTimers.get(event.sessionId));rowTimers.delete(event.sessionId);pendingRows.delete(event.sessionId);}
      if(event.kind==='stream_end'||event.kind==='complete'){flushRows(event.sessionId);flushStream(event.sessionId,true);}
      if ((event.historyToolDetail || event.historyToolGroup) && typeof event.id === 'string' && typeof event.sessionId === 'string') {
        // Live tier-one refs carry category/status only, never scripts or output bodies.
        queueRow(event.sessionId, {
          id: event.id, sessionId: event.sessionId, provider: event.provider,
          timestamp: event.timestamp, kind: 'tool_use', toolId: event.toolId,
          toolName: event.toolName, toolInput: {}, status: event.status,
          historyToolDetail: event.historyToolDetail, historyToolGroup: event.historyToolGroup,
          ...(event.status === 'completed' || event.status === 'failed' ? { toolResult: { content: '', isError: event.status === 'failed' } } : {}),
        } as NormalizedMessage);
      }
      if ((event.kind === 'text' || event.kind === 'thinking') && typeof event.id === 'string' && (event.role === 'assistant' || event.role === 'user' || event.role === undefined) && typeof event.sessionId === 'string' && (typeof event.content === 'string' || typeof event.text === 'string')) {
        queueRow(event.sessionId, event as NormalizedMessage);
      }
    });
    return () => { unsubscribe(); for(const timer of rowTimers.values())clearTimeout(timer);pendingRows.clear(); for (const timer of streamTimers.values()) clearTimeout(timer); streams.clear(); updateMessageSyncQueue(0, 0); };
  }, [store, subscribe]);
}
