import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { acknowledgeRequestBytes } from '@/modules/hub/request-byte-meter.service.js';

test('Hub acknowledges actual multipart bytes and passive metering cannot consume an unread upload',async()=>{
  const server=http.createServer(async(request,response)=>{
    acknowledgeRequestBytes(request,response);
    assert.equal(request.readableFlowing,null,'meter must not start consuming a body');
    await delay(20);
    let received=0;for await(const chunk of request)received+=chunk.length;
    response.end(String(received));
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  try {
    const form=new FormData();form.append('file',new Blob(['中文正文'.repeat(100)]),'sample.txt');
    const response=await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/upload`,{method:'POST',body:form});
    const actual=Number(await response.text());assert.ok(actual>Buffer.byteLength('中文正文'.repeat(100)));
    assert.equal(Number(response.headers.get('X-CloudCLI-Upload-Bytes')),actual);
  }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));}
});
