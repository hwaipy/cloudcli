import type { IncomingMessage, ServerResponse } from 'node:http';

/** Hub HTTP entry records consumed wire-body bytes without enabling flowing
 * mode or buffering uploads. The response acknowledges bytes actually received;
 * a rejected/aborted upload must never be reported as its intended file size. */
export function acknowledgeRequestBytes(request:IncomingMessage,response:ServerResponse):void {
  let received=0;
  response.setHeader('X-CloudCLI-Upload-Bytes','0');
  const emit=request.emit;
  request.emit=function(event:string|symbol,...args:unknown[]) {
    if(event==='data') {
      const chunk=args[0];
      received+=typeof chunk==='string'?Buffer.byteLength(chunk):Buffer.isBuffer(chunk)?chunk.length:0;
      if(!response.headersSent)response.setHeader('X-CloudCLI-Upload-Bytes',String(received));
    }
    return emit.call(this,event,...args);
  };
}
