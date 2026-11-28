import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { fetchTelegram } from '../src/cinema/telegram-fetch.ts';

test('Telegram использует прокси контейнера и соблюдает NO_PROXY',async t=>{
  const server=createServer((_req,res)=>res.end('direct'));
  const connects:string[]=[];
  server.on('connect',(req,socket)=>{
    connects.push(req.url ?? '');
    socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>new Promise<void>(resolve=>server.close(()=>resolve())));
  const local='http://127.0.0.1:'+(server.address() as AddressInfo).port;
  const overrides={http_proxy:local,https_proxy:local,no_proxy:'127.0.0.1'};
  for(const [key,value] of Object.entries(overrides)) {
    const old=process.env[key];
    process.env[key]=value;
    t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old;});
  }
  await assert.rejects(fetchTelegram('https://api.telegram.org/',{signal:AbortSignal.timeout(3000)}));
  assert.deepEqual(connects,['api.telegram.org:443']);
  assert.equal(await (await fetchTelegram(local)).text(),'direct');
});
