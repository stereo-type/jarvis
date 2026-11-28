import test from 'node:test';
import assert from 'node:assert/strict';
import { cinemaWebhookSecret, initialCinemaStatus } from '../src/cinema/webhook.ts';

import { pollCinemaUpdates } from '../src/cinema/updates.ts';

test('пустой override даёт стабильный секрет для этого бота',async()=>{
  const config={...env,APP_CINEMA_WEBHOOK_SECRET:''};
  const secret=cinemaWebhookSecret(config);
  assert.match(secret,/^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(secret,cinemaWebhookSecret({...config,JARVIS_CRED_TELEGRAM__BOT_TOKEN:'2000:other'}));

});

const env={APP_PUBLIC_URL:'https://jarvis.example/',JARVIS_CRED_TELEGRAM__BOT_TOKEN:'1000:example',JARVIS_CFG_TELEGRAM__FILMOBOT_ID:'2000',APP_CINEMA_WEBHOOK_SECRET:'0123456789abcdef'};

test('поиск доступен до подключения Filmobot и учитывает явное отключение',()=>{
  for(const mode of [undefined,'search','true']){
    const state=initialCinemaStatus(mode,true);
    assert.equal(state.enabled,true);
    assert.equal(state.canSend,false);
  }
  assert.equal(initialCinemaStatus('false',true).enabled,false);
  assert.equal(initialCinemaStatus('typo',true).enabled,false);
});

test('переключает только собственный webhook и подтверждает пачку после обработки',async()=>{
  for (const url of ['',env.APP_PUBLIC_URL+'telegram/cinema/receipt','https://other.example/']) {
    const calls:string[]=[];
    const handled:number[]=[];
    const stop=new AbortController();
    let ready=false;
    const run=pollCinemaUpdates(env,stop.signal,async update=>{handled.push((update as {update_id:number}).update_id);},
      async()=>{ready=true;},async(input,init)=>{
        const method=String(input).split('/').pop()!;
        calls.push(method);
        const body=JSON.parse(String(init?.body));
        if (method==='getWebhookInfo') return Response.json({ok:true,result:{url}});
        if (method==='deleteWebhook') {
          assert.deepEqual(body,{drop_pending_updates:false});
          return Response.json({ok:true,result:true});
        }
        assert.equal(method,'getUpdates');
        if (!ready) {
          assert.equal(body.offset,undefined);
          return Response.json({ok:true,result:[{update_id:41},{update_id:42}]});
        }
        assert.equal(body.offset,43);
        assert.deepEqual(handled,[41,42]);
        stop.abort();
        return Response.json({ok:true,result:[]});
      });
    if (url.includes('other.example')) {
      await assert.rejects(run,/другой webhook/);
      assert.deepEqual(calls,['getWebhookInfo']);
    } else {
      await run;
      assert.equal(calls.includes('deleteWebhook'),Boolean(url));
    }
  }
});

test('ошибка сохранения прерывает чтение до подтверждения Telegram',async()=>{
  const offsets:unknown[]=[];
  await assert.rejects(pollCinemaUpdates(env,new AbortController().signal,async()=>{throw new Error('database offline');},
    async()=>assert.fail(),async(url,init)=>{
      if (String(url).endsWith('getWebhookInfo')) return Response.json({ok:true,result:{url:''}});
      offsets.push(JSON.parse(String(init?.body)).offset);
      return Response.json({ok:true,result:[{update_id:7}]});
    }),/database offline/);
  assert.deepEqual(offsets,[undefined]);
});

test('ошибка Bot API сохраняет причину без токена',async()=>{
  await assert.rejects(pollCinemaUpdates(env,new AbortController().signal,async()=>{},async()=>{},
    async()=>Response.json({ok:false,error_code:409,description:'Conflict: another receiver'},{status:409})),
    /HTTP 409.*another receiver/);
});
