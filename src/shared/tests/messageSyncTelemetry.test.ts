import { afterEach, expect, test, vi } from 'vitest';

import { measureMessageResponse, readMessageSyncTraffic, recordWebSocketTraffic } from '@/shared/utils';
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllGlobals();});
const tick=()=>new Promise(resolve=>setTimeout(resolve,10));
test('counts compressed body length, never decoded bytes, only after a response completes',async()=>{
  const before=readMessageSyncTraffic();
  const response=measureMessageResponse(new Response('a'.repeat(10000),{headers:{'Content-Length':'64','Content-Encoding':'gzip','x-probe':'kept'}}));
  expect(readMessageSyncTraffic().received).toBe(before.received);
  expect(response.headers.get('x-probe')).toBe('kept');expect((await response.text()).length).toBe(10000);await tick();
  expect(readMessageSyncTraffic().received-before.received).toBe(64);
});
test('chunked downloads use encoded Resource Timing size and unavailable measurements stay unknown',async()=>{
  const before=readMessageSyncTraffic();
  vi.spyOn(performance,'getEntriesByName').mockReturnValue([{startTime:10,encodedBodySize:30,decodedBodySize:1000,transferSize:330}] as unknown as PerformanceEntry[]);
  await measureMessageResponse(new Response('x'.repeat(1000),{headers:{'Content-Encoding':'gzip'}}),{url:'https://example.test/api',startedAt:9}).text();await tick();
  expect(readMessageSyncTraffic().received-before.received).toBe(30);
  vi.spyOn(performance,'getEntriesByName').mockReturnValue([]);
  await measureMessageResponse(new Response('x'.repeat(1000)),{url:'https://example.test/api',startedAt:9}).text();await tick();
  expect(readMessageSyncTraffic().received-before.received).toBe(30);expect(readMessageSyncTraffic().receivedUnknown-before.receivedUnknown).toBe(1);
});
test('WebSocket identity bodies count UTF-8 bytes; opaque compressed frames are not guessed',()=>{
  const before=readMessageSyncTraffic();recordWebSocketTraffic('up','中文');recordWebSocketTraffic('down','x'.repeat(10000),true);
  expect(readMessageSyncTraffic().sent-before.sent).toBe(6);expect(readMessageSyncTraffic().received-before.received).toBe(0);
  expect(readMessageSyncTraffic().receivedUnknown-before.receivedUnknown).toBe(1);
});


test('HTTP upload counts the Hub receipt, including multipart overhead, rather than intended input size',async()=>{
  const {authenticatedFetch}=await import('@/shared/api');const before=readMessageSyncTraffic();
  vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response('{}',{headers:{'X-CloudCLI-Upload-Bytes':'123'}})));
  await authenticatedFetch('/api/probe',{method:'POST',body:JSON.stringify({text:'中文'})});
  expect(readMessageSyncTraffic().sent-before.sent).toBe(123);
});

for (const status of [204,205,304]) test(`bodyless HTTP ${status} passes through even when Chromium exposes a stream`,()=>{
 const response={status,body:new ReadableStream(),headers:new Headers()} as Response;
 expect(measureMessageResponse(response)).toBe(response);
});
