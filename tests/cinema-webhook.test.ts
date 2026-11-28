import test from 'node:test';
import assert from 'node:assert/strict';
import { cinemaWebhookSecret, initialCinemaStatus, registerCinemaWebhook } from '../src/cinema/webhook.ts';

test('пустой override даёт стабильный секрет для этого бота',async()=>{
  const config={...env,JARVIS_CINEMA_WEBHOOK_SECRET:''};
  const secret=cinemaWebhookSecret(config);
  assert.match(secret,/^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(secret,cinemaWebhookSecret({...config,JARVIS_BOT_TOKEN:'2000:other'}));
  await registerCinemaWebhook(config,async(input,init)=>{
    if(String(input).endsWith('/getWebhookInfo'))return Response.json({ok:true,result:{url:''}});
    assert.equal(JSON.parse(String(init?.body)).secret_token,secret);
    return Response.json({ok:true,result:true});
  });
});

const env={JARVIS_PUBLIC_URL:'https://jarvis.example/',JARVIS_BOT_TOKEN:'1000:example',JARVIS_FILMOBOT_ID:'2000',JARVIS_CINEMA_WEBHOOK_SECRET:'0123456789abcdef'};

test('называет этап и безопасную причину сбоя Telegram',async()=>{
  const nested=Object.assign(new Error('private-proxy-password'),{code:'ECONNREFUSED'});
  const failure=new TypeError('fetch https://api.telegram.org/bot'+env.JARVIS_BOT_TOKEN,{cause:new AggregateError([nested])});
  for (const method of ['getWebhookInfo','setWebhook']) {
    const call=registerCinemaWebhook(env,async input=>{
      if (String(input).endsWith(method)) throw failure;
      return Response.json({ok:true,result:{url:''}});
    });
    await assert.rejects(call,(e:Error)=>{
      assert.match(e.message,method==='getWebhookInfo'?/Проверка/:/Регистрация/);
      assert.match(e.message,/ECONNREFUSED/);
      assert.ok(!e.message.includes(env.JARVIS_BOT_TOKEN) && !e.message.includes('password'));
      return true;
    });
  }
  await assert.rejects(registerCinemaWebhook(env,async()=>new Response('<html>proxy</html>')),/формате JSON/);
  await assert.rejects(registerCinemaWebhook(env,async()=>new Response(null,{status:407})),/HTTP 407/);
  await assert.rejects(registerCinemaWebhook(env,async input=>String(input).endsWith('getWebhookInfo')
    ? Response.json({ok:true,result:{url:''}})
    : Response.json({description:'Bad Request: bad webhook: Failed to resolve host: private detail'},{status:400})),
  (err:Error)=>err.message.includes('публичного домена Jarvis') && !err.message.includes('private detail'));
  await assert.rejects(registerCinemaWebhook(env,async input=>Response.json({
    ok:true,result:String(input).endsWith('getWebhookInfo')?{url:''}:false,
  })),/не подтвердил регистрацию/);
});

test('поиск доступен до подключения Filmobot и учитывает явное отключение',()=>{
  for(const mode of [undefined,'search','true']){
    const state=initialCinemaStatus(mode,true);
    assert.equal(state.enabled,true);
    assert.equal(state.canSend,false);
  }
  assert.equal(initialCinemaStatus('false',true).enabled,false);
  assert.equal(initialCinemaStatus('typo',true).enabled,false);
});

test('webhook registration preserves other webhook consumers and queued updates',async()=>{
  for(const url of ['','https://jarvis.example/telegram/cinema/receipt','https://elsewhere.example/bot']){
    const calls:string[]=[];
    const setup=registerCinemaWebhook(env,async(input,init)=>{
      const method=String(input).split('/').pop()!;
      calls.push(method);
      if(method==='getWebhookInfo')return Response.json({ok:true,result:{url}});
      assert.deepEqual(JSON.parse(String(init?.body)),{url:'https://jarvis.example/telegram/cinema/receipt',secret_token:env.JARVIS_CINEMA_WEBHOOK_SECRET,allowed_updates:['message'],drop_pending_updates:false});
      return Response.json({ok:true,result:true});
    });
    if(url.includes('elsewhere')){
      await assert.rejects(setup,/другой webhook/);
      assert.deepEqual(calls,['getWebhookInfo']);
    } else{
      await setup;
      assert.deepEqual(calls,['getWebhookInfo','setWebhook']);
    }
  }
});
