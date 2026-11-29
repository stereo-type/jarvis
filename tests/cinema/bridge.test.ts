import { installCinema, cinemaWorkflowId } from '../../src/cinema/install.ts';
import { NativeCinemaLocal } from '../../src/cinema/native-local.ts';
import { nativeCinemaOptions } from '../../src/cinema/native-options.ts';
import { NativeCinemaTelegram, type NativeCinemaTransferSources } from '../../src/cinema/native-telegram.ts';
import { NativeRuntime } from '../../src/runner/native-runtime.ts';
import type { NativeNode, NativeWorkflow } from '../../src/config/workflow-v2.ts';
import assert from 'node:assert/strict';
import { createHash,createHmac,randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { Pool } from 'pg';
import { CinemaBridge, type CinemaAdapters } from '../../src/cinema/bridge.ts';
import { downloadTorrent,searchReleases } from '../../src/cinema/rutor.ts';
import { sendCinemaCommand,sendFilmobotPing,sendTorrentDocument } from '../../src/cinema/telegram.ts';
import { pollCinemaUpdates } from '../../src/cinema/updates.ts';
import { receiptPath } from '../../src/cinema/webhook.ts';
import { Runner } from '../../src/runner/engine.ts';
import { migrate } from '../../src/runner/storage.ts';
import { telegramAuth } from '../../src/telegram/auth.ts';
import { miniAppServer } from '../../src/telegram/server.ts';
import { Accounts } from '../../src/accounts.ts';
import { WorkflowEditor } from '../../src/editor.ts';
import { QueueJobs } from '../../src/n8n/jobs.ts';
import { CinemaProbe } from '../../src/cinema/probe.ts';

const info = Buffer.from('d6:lengthi1e4:name11:fixture.bin12:piece lengthi16384e6:pieces20:01234567890123456789e');
const file = Buffer.concat([Buffer.from('d4:info'),info,Buffer.from('e')]);
const hash = createHash('sha1').update(info).digest('hex');
const digest = createHash('sha256').update(file).digest('hex');
const token='1000:fixture';
const secret='isolated_test_secret';
const env={APP_CINEMA_ENABLED:'true',APP_CINEMA_TRANSPORT:'telegram',JARVIS_CRED_TELEGRAM__BOT_TOKEN:token,JARVIS_CFG_TELEGRAM__FILMOBOT_ID:'2000'};

async function filmobot(path:string,payload?:object) {
  const res=await fetch('http://filmobot:8080/'+path,{method:'POST',body:JSON.stringify(payload??{})});
  const result=await res.json();
  assert.equal(res.status,200,JSON.stringify(result));
  return result;
}

async function miniApp(t: TestContext, pool: Pool, runner: Runner, canSend = () => true, probe?:CinemaProbe) {
  const admins=new Set(['42']);
  const auth=telegramAuth(token,'42,43');
  const server = miniAppServer(runner, auth, new Accounts(pool,auth.allowed,admins), async () => {},
    () => ({enabled: true, canSend: canSend()}), new WorkflowEditor(pool), admins, new QueueJobs(pool, false), secret,probe);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;

  async function login(actor: number) {
    const init = new URLSearchParams({auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({id: actor})});
    const key = createHmac('sha256', 'WebAppData').update(token).digest();
    init.set('hash', createHmac('sha256', key).update([...init].map(([k,v]) => k + '=' + v).join('\n')).digest('hex'));
    const session = await fetch(base + '/api/session', {method: 'POST', headers: {'content-type': 'application/json'},
      body: JSON.stringify({initData: init.toString()})});
    assert.equal(session.status, 200);
    const bearer = (await session.json()).token;
    return async (path: string, data?: object) => {
      const res = await fetch(base + path, {method: data ? 'POST' : 'GET',
        headers: {authorization: 'Bearer ' + bearer, 'content-type': 'application/json'},
        ...(data && {body: JSON.stringify(data)})});
      assert.ok(res.ok, 'Mini App returned ' + res.status);
      return res.json();
    };
  }

  async function webhook(text: string, peer = 2000, key = secret) {
    const res = await fetch(base + receiptPath, {method: 'POST',
      headers: {'content-type': 'application/json', 'x-telegram-bot-api-secret-token': key},
      body: JSON.stringify({message: {chat: {type: 'private', id: peer}, from: {id: peer, is_bot: true}, text}})});
    return res.status;
  }
  return {login, webhook};
}

test('ручной ping из worker до разрешённого Filmobot и pong через webhook',async t=>{
  const pool=new Pool({connectionString:process.env.DATABASE_URL});
  t.after(()=>pool.end());
  await migrate(pool);
  const probe=new CinemaProbe(pool,env,async(side,_env,note)=>{
    note('проверен '+side);return true;
  },async(_token,_peer,id)=>{
    const result=await filmobot('command',{text:'jarvis.ping/1 '+id});
    assert.equal(result.text,'filmobot.pong/1 '+id);
    assert.equal(await webhook(result.text,2000,'wrong'),403);
    assert.equal(await webhook(result.text,2001),200);
    assert.equal((await pool.query('SELECT pong FROM jarvis_cinema_probe')).rows[0].pong,null);
    assert.equal(await webhook(result.text),200);
  });
  const runner=new Runner(pool,env);
  await runner.cinema.setReplyRouteReady(true);
  const {login,webhook}=await miniApp(t,pool,runner,()=>true,probe);
  const api=await login(42);
  const other=await login(43);
  const {id}=await api('/api/cinema/ping',{});
  assert.equal((await api('/api/cinema/ping',{})).id,id);
  const path='/api/cinema/ping/'+id;
  await assert.rejects(other(path),/403/);
  await assert.rejects(other('/api/cinema/ping',{}),/403/);
  assert.equal((await api(path)).worker,'queued');
  await Promise.all([probe.run('worker'),probe.run('worker')]);
  const report=await api(path);
  assert.deepEqual([report.app,report.worker],['ok','ok']);
  assert.match(report.events.at(-1).message,/Pong получен/);
  assert.equal(report.events.filter((e:{message:string})=>e.message.includes('Отправляем служебный')).length,1);
});

test('журнал Mini App показывает ответ sendMessage при отключённой связи между ботами',async t=>{
  const pool=new Pool({connectionString:process.env.DATABASE_URL});
  t.after(()=>pool.end());
  await migrate(pool);
  await pool.query("UPDATE jarvis_cinema_probe SET started=now()-interval '2 minutes'");
  const probe=new CinemaProbe(pool,env,async()=>true,(bot,peer,id)=>sendFilmobotPing(bot,peer,id,async()=>
    Response.json({ok:false,error_code:400,description:'Bad Request: USER_BOT_TO_BOT_DISABLED'},{status:400})));
  const runner=new Runner(pool,env);
  await runner.cinema.setReplyRouteReady(true);
  const {login}=await miniApp(t,pool,runner,()=>true,probe);
  const api=await login(42);
  const {id}=await api('/api/cinema/ping',{});
  await probe.run('worker');
  const report=await api('/api/cinema/ping/'+id);
  assert.equal(report.worker,'failed');
  assert.equal(report.events.at(-1).message,'Telegram sendMessage · HTTP 400 · error_code=400 · Bad Request: USER_BOT_TO_BOT_DISABLED');
});

test('Mini App → RuTor → Telegram document → Filmobot watch folder → authenticated receipt after restart and redelivery',async t=>{
  const pool=new Pool({connectionString:process.env.DATABASE_URL});
  t.after(()=>pool.end());
  await migrate(pool);
  const replies:{text:string;files:number;storedDigest:string|null}[]=[];
  let downloads=0;
  const adapters:CinemaAdapters={
    search:(query,limit)=>searchReleases(query,limit,async()=>new Response('<table id="index"><tr><td>date</td><td><a href="/torrent/7/a">Fixture</a><a href="magnet:?xt=urn:btih:'+hash+'">M</a></td><td>1 B</td><td><span class="green">1</span><span class="red">0</span></td></tr></table>')),
    download:(id,h)=>downloadTorrent(id,h,async()=>{downloads++;return new Response(Uint8Array.from(file));}),
    send:(bot,peer,command,sum,bytes)=>sendTorrentDocument(bot,peer,command,sum,bytes,async(_url,init)=>{
      const form=init?.body as FormData;
      const caption=String(form.get('caption'));
      const [,wireCommand,wireDigest]=caption.split(' ');
      const attachment=form.get('document') as File;
      replies.push(await filmobot('send',{command:wireCommand,digest:wireDigest,bytes:Buffer.from(await attachment.arrayBuffer()).toString('base64')}));
      return Response.json({ok:true,result:{message_id:71,chat:{type:'private',id:Number(form.get('chat_id'))},caption,document:{file_id:'doc'}}});
    })
  };
  const fresh=()=>new Runner(pool,env,new CinemaBridge(pool,env,adapters));
  let runner=fresh();
  await runner.publish('examples/services/filmobot.connection.json','examples/workflows/cinema-search.json');
  let canSend=false;
  const {login,webhook}=await miniApp(t,pool,runner,()=>canSend);
  const api=await login(42);
  const run=await api('/api/runs',{});
  const path='/api/runs/'+run.id;
  await api(path+'/actions',{step:'query',event:'submit',data:{query:'Fixture'}});
  await runner.tick();await runner.tick();
  const choice=await api(path);
  assert.equal(choice.choices[0].value,'rutor:7');
  runner=fresh();
  const select=()=>api(path+'/actions',{step:'choose',event:'select',data:{value:'rutor:7'}});
  await assert.rejects(select(),/503/);
  assert.equal((await api(path)).step,'choose');
  assert.equal(downloads,0);
  canSend=true;
  await Promise.all([select(),select()]);
  await runner.tick();
  assert.equal(replies.length,1);
  assert.equal(replies[0]!.files,1);
  assert.equal(replies[0]!.storedDigest,digest);
  assert.equal((await api(path)).step,'enqueue');
  const original=replies[0]!.text;
  const [,command]=original.split(' ');
  assert.equal(original,'filmobot.torrent/1 '+command+' '+digest+' stored');
  assert.equal(await webhook(original,2000,'wrong'),403);
  assert.equal(await webhook(original,2001),200);
  assert.equal(await webhook(original.replace(digest,'0'.repeat(64)),2000),200);
  assert.equal((await pool.query('SELECT receipt FROM jarvis_cinema_deliveries')).rows[0].receipt,null);
  await filmobot('consume');await filmobot('restart');
  await pool.query('UPDATE jarvis_cinema_deliveries SET next_send=now()');
  await pool.query('UPDATE jarvis_runs SET due=now() WHERE id=$1',[run.id]);
  runner=fresh();
  await runner.tick();
  assert.equal(replies[1]!.text,original);
  assert.equal(replies[1]!.files,0);
  assert.equal(downloads,1);
  // A confirmed write can arrive after Jarvis has already displayed the timeout.
  await pool.query('UPDATE jarvis_cinema_deliveries SET deadline=now()');
  await pool.query('UPDATE jarvis_runs SET due=now() WHERE id=$1',[run.id]);
  await runner.tick();
  assert.equal((await api(path)).step,'uncertain');
  assert.equal(await webhook(original,2000),200);
  await runner.tick();
  assert.equal((await api(path)).step,'submitted');
  assert.equal((await api(path)).receipt,command);
  assert.equal(await webhook(original,2000),200);
  assert.equal(await runner.tick(),false);
  assert.equal(replies.length,2);
  assert.equal((await pool.query('SELECT document FROM jarvis_cinema_deliveries')).rows[0].document,null);
});

test('Mini App resumes a Filmobot search and submits its remote selection once after redelivery', async t => {
  const pool = new Pool({connectionString: process.env.DATABASE_URL});
  t.after(() => pool.end());
  await migrate(pool);
  const localRequests: {query: string; mirror: string}[] = [];
  let localDownloads = 0;
  let documents = 0;
  type Command = Parameters<typeof sendCinemaCommand>[2];
  type Exchange = {command: Command; text: string; searches: {query: string; limit: number}[];
    downloads: number; files: Record<string,string>};
  const exchanges: Exchange[] = [];
  let firstSendView: {executor?:string; telegramAccepted?:boolean}|undefined;
  const adapters: CinemaAdapters = {
    search: (query, limit) => searchReleases(query, limit, async url => {
      localRequests.push({query, mirror: new URL(String(url)).hostname});
      if (query === 'No results') return new Response('<p>Результатов поиска 0</p><table id="index"></table>');
      return new Response(null, {status: 503});
    }),
    download: async () => { localDownloads++; throw new Error('Remote releases must be downloaded on Filmobot'); },
    send: async () => { documents++; throw new Error('Remote releases must be selected by command'); },
    sendCommand: (bot, peer, command) => sendCinemaCommand(bot, peer, command, async (url, init) => {
      const request = new Request(url, init);
      assert.equal(new URL(request.url).pathname, '/bot' + token + '/sendMessage');
      const body = request.headers.get('content-type')?.includes('application/json')
        ? await request.json() : Object.fromEntries(await request.formData());
      assert.equal(String(body.chat_id), '2000');
      if (!firstSendView) firstSendView=await pendingView();
      const result = await filmobot('command', {text: body.text});
      exchanges.push({command, ...result});
      return Response.json({ok: true, result: {message_id: exchanges.length, chat: {type: 'private', id: 2000}, text: body.text}});
    }),
  };

  const fresh = () => new Runner(pool, env, new CinemaBridge(pool, env, adapters));
  let runner = fresh();
  await runner.publish('examples/services/filmobot.connection.json', 'examples/workflows/cinema-search.json');
  const {login, webhook} = await miniApp(t, pool, runner);
  const api = await login(42);
  async function start(query: string) {
    const {id} = await api('/api/runs', {});
    const path = '/api/runs/' + id;
    await api(path + '/actions', {step: 'query', event: 'submit', data: {query}});
    await runner.tick();
    return {id, path};
  }
  async function redeliver(runId: string, commandId: string) {
    await pool.query('UPDATE jarvis_filmobot_commands SET next_send=now() WHERE command=$1', [commandId]);
    await pool.query('UPDATE jarvis_runs SET due=now() WHERE id=$1', [runId]);
    runner = fresh();
    assert.equal(await runner.tick(), true);
  }
  function readReply(exchange: Exchange) {
    const prefix = 'filmobot.cinema/1 ';
    assert.ok(exchange.text?.startsWith(prefix), 'Filmobot reply: ' + exchange.text);
    return JSON.parse(exchange.text.slice(prefix.length));
  }

  await runner.cinema.setReplyRouteReady(true);
  const empty = await start('No results');
  await runner.tick();
  const emptyView = await api(empty.path);
  assert.equal(emptyView.step, 'empty');
  assert.match(emptyView.title, /^Ничего не найдено/);
  assert.deepEqual(localRequests, [{query: 'No results', mirror: 'rutor.is'}]);
  assert.equal(exchanges.length, 0);
  const emptyCommands = await pool.query('SELECT command FROM jarvis_filmobot_commands WHERE run=$1', [empty.id]);
  assert.equal(emptyCommands.rowCount, 0);

  await runner.cinema.setReplyRouteReady(false);
  const blocked=await start('Webhook offline');
  assert.equal((await api(blocked.path)).queued,true);
  await pool.query('UPDATE jarvis_filmobot_commands SET deadline=now() WHERE run=$1',[blocked.id]);
  await pool.query('UPDATE jarvis_runs SET due=now() WHERE id=$1',[blocked.id]);
  await runner.tick();
  assert.equal((await api(blocked.path)).step,'failure');
  assert.equal((await api(blocked.path+'/history')).at(-1).outcome,'FILMOBOT_REPLY_ROUTE_UNAVAILABLE');
  assert.equal(exchanges.length,0);

  const query = 'Remote Fixture';
  const drafts=await Promise.all([api('/api/runs',{}),api('/api/runs',{})]);
  const historyBefore=await api('/api/runs');
  for(const draft of drafts) assert.ok(!historyBefore.some((row:{id:string})=>row.id===draft.id));
  const submitDraft=(draft:{id:string})=>api('/api/runs/'+draft.id+'/actions',{step:'query',event:'submit',data:{query}});
  const [first,second]=await Promise.all(drafts.map(submitDraft));
  assert.equal(second.id,first.id);
  const id=first.id;
  const path='/api/runs/'+id;
  const pendingView=()=>api(path);
  for(const draft of drafts) assert.equal((await api('/api/runs/'+draft.id)).id,id);
  assert.equal((await api('/api/runs')).filter((row:{query:string})=>row.query===query).length,1);
  await runner.tick();
  assert.equal((await api(path)).queued,true);
  assert.equal(exchanges.length,0);
  await runner.cinema.setReplyRouteReady(true);
  await pool.query('UPDATE jarvis_runs SET due=now() WHERE id=$1',[id]);
  await runner.tick();
  assert.deepEqual([firstSendView?.executor,firstSendView?.telegramAccepted],['filmobot',false]);
  assert.equal((await api(path)).telegramAccepted,true);
  assert.equal(exchanges.length, 1);
  const search = exchanges[0]!;
  assert.deepEqual(search.command, {op: 'search', id: search.command.id, query, limit: 5});
  assert.deepEqual(search.searches, [{query, limit: 5}]);
  assert.deepEqual(search.files, {});
  const searchReply = readReply(search);
  assert.equal(searchReply.ok, true);
  assert.equal(searchReply.op, 'search');
  assert.equal(searchReply.id, search.command.id);
  assert.equal((await api(path)).step, 'search');
  assert.equal(await webhook(search.text, 2000, 'invalid'), 403);
  assert.equal(await webhook(search.text, 2001), 200);

  await filmobot('restart');
  await redeliver(id, search.command.id);
  assert.equal(exchanges.length, 2);
  assert.deepEqual(exchanges[1]!.command, search.command);
  assert.deepEqual(readReply(exchanges[1]!), searchReply);
  assert.deepEqual(exchanges[1]!.searches, search.searches);
  assert.deepEqual(localRequests, [
    {query: 'No results', mirror: 'rutor.is'},
    {query: 'Webhook offline', mirror: 'rutor.is'},
    {query: 'Webhook offline', mirror: 'rutor.info'},
    {query, mirror: 'rutor.is'},
    {query, mirror: 'rutor.info'},
  ]);
  // The old deployment timed out and rotated the run command before Telegram delivered the result.
  await pool.query('UPDATE jarvis_filmobot_commands SET deadline=now() WHERE command=$1',[search.command.id]);
  await pool.query('UPDATE jarvis_runs SET due=now() WHERE id=$1',[id]);
  await runner.tick();
  assert.equal((await api(path)).step,'failure');
  await pool.query('UPDATE jarvis_runs SET command=gen_random_uuid() WHERE id=$1',[id]);
  const stop=new AbortController();
  await pollCinemaUpdates(env,stop.signal,update=>runner.cinema.receive(update),async()=>{},async(url,init)=>{
    if (String(url).endsWith('/getWebhookInfo')) return Response.json({ok:true,result:{url:''}});
    const body=JSON.parse(String(init?.body));
    if (body.offset===undefined) {
      const message={chat:{type:'private',id:2000},from:{id:2000,is_bot:true},text:search.text};
      return Response.json({ok:true,result:[{update_id:81,message},{update_id:82,message}]});
    }
    assert.equal(body.offset,83);
    stop.abort();
    return Response.json({ok:true,result:[]});
  });
  await runner.tick();
  await runner.tick();
  const choice = await api(path);
  assert.equal(choice.step, 'choose');
  assert.equal(choice.executor, 'filmobot');
  assert.equal(choice.choices.length,5);
  assert.deepEqual(choice.choices[0], {value:'rutor:17',label:query,details:{size:'1 B',seeds:3}});
  assert.equal(exchanges.length,2);
  const select = {step: 'choose', event: 'select', data: {value: 'rutor:17'}};
  const other = await login(43);
  await assert.rejects(other(path), /404/);
  await assert.rejects(other(path + '/actions', select), /404/);
  assert.equal((await api(path)).step, 'choose');

  runner = fresh();
  await Promise.all([api(path + '/actions', select), api(path + '/actions', select)]);
  await runner.tick();
  assert.equal(exchanges.length, 3);
  const submit = exchanges[2]!;
  assert.deepEqual(submit.command, {op: 'select', id: submit.command.id, searchId: searchReply.searchId, releaseId: 'rutor:17'});
  assert.notEqual(submit.command.id, search.command.id);
  assert.deepEqual(submit.files, {'rutor-17.torrent': digest});
  assert.equal(submit.downloads, 1);
  const submitReply = readReply(submit);
  assert.equal(submitReply.ok, true);
  assert.equal(submitReply.op, 'select');
  assert.equal(submitReply.id, submit.command.id);
  assert.equal(typeof submitReply.submissionId, 'string');
  assert.equal((await api(path)).step, 'enqueue');

  await filmobot('consume');
  await filmobot('restart');
  await redeliver(id, submit.command.id);
  assert.equal(exchanges.length, 4);
  assert.deepEqual(exchanges[3]!.command, submit.command);
  assert.deepEqual(readReply(exchanges[3]!), submitReply);
  assert.deepEqual(exchanges[3]!.files, {});
  assert.equal(exchanges[3]!.downloads, 1);
  assert.equal(await webhook(submit.text), 200);
  await runner.tick();
  const submitted = await api(path);
  assert.equal(submitted.step, 'submitted');
  assert.equal(submitted.receipt, submitReply.submissionId);
  assert.equal(await webhook(submit.text), 200);
  assert.equal(await runner.tick(), false);
  assert.equal(localDownloads, 0);
  assert.equal(documents, 0);
  assert.equal(exchanges.length, 4);
  for(const draft of drafts) assert.equal((await submitDraft(draft)).id,id);
  const repeat=await submitDraft(await api('/api/runs',{}));
  assert.notEqual(repeat.id,id);
});

test('native Telegram outbox: ожидание маршрута, ранний ответ, проверенный выбор и поздняя квитанция', {timeout:45_000}, async t=>{
  const pool=new Pool({connectionString:process.env.DATABASE_URL});
  t.after(()=>pool.end());
  await migrate(pool);
  await filmobot('consume');
  const actor='42';
  const nativeFile=Buffer.from(file.toString().replace('fixture.bin','native1.bin'));
  const nativeDigest=createHash('sha256').update(nativeFile).digest('hex');
  const artifactRef=randomUUID(),snapshotId=randomUUID();
  let remoteSearchId='';
  let allowSnapshotRun='';
  let snapshotExpiry=new Date();
  let abortAfterSend:AbortController|undefined;
  let refuse=false;
  const documents:{command:string;text:string;files:number}[]=[];
  const commands:{command:string;text:string;downloads:number;files:Record<string,string>}[]=[];
  const sources:NativeCinemaTransferSources={
    async snapshot(scope) {
      if (scope.actorId!==actor || scope.runId!==allowSnapshotRun || scope.snapshotId!==snapshotId) return;
      return {source:'remote',peer:'2000',searchId:remoteSearchId,items:[{releaseId:'rutor:17'}],expires:snapshotExpiry};
    },
    async artifact(scope) {
      if (scope.actorId===actor && scope.artifactRef===artifactRef) return {bytes:nativeFile,sha256:nativeDigest,expires:new Date(Date.now()+600_000)};
    },
  };
  const transport={
    sendDocument: (...[bot,peer,command,hash,bytes,_,username,stop]:Parameters<typeof sendTorrentDocument>)=>
      sendTorrentDocument(bot,peer,command,hash,bytes,async(_url,init)=>{
        if (refuse) return Response.json({ok:false,error_code:400,description:'Rejected fixture'},{status:400});
        const form=init?.body as FormData;
        assert.equal(form.get('chat_id'),'2000');
        const attachment=form.get('document') as File;
        const caption=String(form.get('caption'));
        const [,wireId,wireDigest]=caption.split(' ');
        assert.equal(wireId,command);
        assert.equal(wireDigest,nativeDigest);
        const result=await filmobot('send',{command:wireId,digest:wireDigest,bytes:Buffer.from(await attachment.arrayBuffer()).toString('base64')});
        documents.push({command,...result});
        if (abortAfterSend) {
          abortAfterSend.abort();
          throw new Error('worker disconnected after send');
        }
        return Response.json({ok:true,result:{message_id:1,chat:{id:2000,type:'private'},caption,document:{file_id:'doc'}}});
      },username,stop),
    sendCommand: (...[bot,peer,command,_,username,stop]:Parameters<typeof sendCinemaCommand>)=>
      sendCinemaCommand(bot,peer,command,async(_url,init)=>{
        const body=init?.body as URLSearchParams;
        const text=body.get('text');
        assert.equal(body.get('chat_id'),'2000');
        const result=await filmobot('command',{text});
        commands.push({command:command.id,...result});
        return Response.json({ok:true,result:{message_id:1,chat:{id:2000,type:'private'},text}});
      },username,stop),
  };
  const fresh=(settings=env)=>{
    const telegram=new NativeCinemaTelegram(pool,sources,settings,transport);
    const native=new NativeRuntime(pool,{operations:telegram.registrations()});
    return new Runner(pool,settings,undefined,native,telegram);
  };
  let runner=fresh();
  const editor=new WorkflowEditor(pool,runner.native.registry);
  const {webhook}=await miniApp(t,pool,runner);
  const text={type:'string'};
  const object = (properties:NativeNode['config'] = {}) => ({type:'object',properties,required:Object.keys(properties),additionalProperties:false});
  const empty=object();
  const error=object({code:text});
  const type=object({receipt:text});
  const release=object({releaseId:text,title:text,size:text,seeds:{type:'integer'},leeches:{type:'integer'}});
  const searchOutcome={
    found:object({items:{type:'array',items:release},expiresAt:{type:'string',format:'date-time'},searchId:text,peer:text}),
    empty,error,
  };
  const deliveryOutcome={stored:type,rejected:error,uncertain:error};

  async function install(kind:'search'|'document'|'select') {
    const op=kind==='document'?'telegram.sendDocument':'filmobot.'+kind;
    const event=kind==='search'?'filmobot.search.reply':'filmobot.delivery.reply';
    const ends=kind==='search'?searchOutcome:deliveryOutcome;
    const results=['timeout','failed',...Object.keys(ends)];
    const inputs: NativeNode['inputs']=kind==='search'?{query:{source:'output',nodeId:'start',port:'submit',path:['query']}}
      :kind==='document'?{artifactRef:{source:'literal',value:artifactRef}}
      :{snapshotId:{source:'literal',value:snapshotId},releaseId:{source:'literal',value:'rutor:17'}};
    const workflow:NativeWorkflow={
      schemaVersion:'jarvis.workflow/v2',id:'fixture.telegram.'+kind,title:'Telegram '+kind,entry:'start',triggers:[{id:'manual',type:'manual'}],
      nodes:[
        {nodeId:'start',type:'ui.form',version:1,position:[0,0],
          config:{title:'Ввод',fields:[{key:'query',label:'Название',minLength:1,maxLength:200}]},inputs:{}},
        {nodeId:'send',type:'operation.call',version:1,position:[100,0],
          config:{provider:kind==='document'?'telegram':'filmobot',operation:op,operationVersion:1},connectionId:'telegram-family',inputs},
        {nodeId:'wait',type:'wait.reply',version:1,position:[200,0],
          config:{event,timeoutMs:300_000,lateReply:kind==='search'?'resume':'reconcile',
            outcomes:Object.fromEntries(Object.entries(ends).map(([title,schema])=>[title,{title,schema}]))},
          inputs:{correlationId:{source:'output',nodeId:'send',port:'queued',path:['correlationId']}}},
        ...results.map((nodeId,i):NativeNode=>({nodeId,type:'ui.result',version:1,position:[300,50*i],config:{title:nodeId},inputs:{}})),
      ],
      edges:[
        {from:{nodeId:'start',port:'submit'},to:{nodeId:'send',port:'in'}},
        {from:{nodeId:'send',port:'queued'},to:{nodeId:'wait',port:'in'}},
        {from:{nodeId:'send',port:'error'},to:{nodeId:'failed',port:'in'}},
        ...results.filter(result=>result!=='failed').map(port=>({from:{nodeId:'wait',port},to:{nodeId:port,port:'in' as const}})),
      ],
    };
    const draft=await editor.create({id:workflow.id,title:workflow.title,schemaVersion:workflow.schemaVersion});
    await editor.write(workflow.id,'draft',{revision:draft.revision,version:draft.version,graph:workflow},actor);
    const ready=await editor.read(workflow.id);
    await editor.write(workflow.id,'publish',{revision:ready.revision,version:ready.version},actor);
    return workflow.id;
  }

  async function start(workflow:string) {
    const run=await runner.startPublished(workflow,actor,randomUUID());
    assert.ok(await runner.act(run,actor,'start','submit',{query:'K07 Fixture'}));
    const view=await runner.native.view(run,actor);
    assert.equal(view.step,'send');
    assert.equal(await runner.tick(),true);
    return {run,command:view.stepId};
  }
  async function state(run:string) {
    const view=await runner.view(run,actor);
    assert.ok('transport' in view && view.transport);
    return view.transport;
  }
  async function tick(signal?:AbortSignal) {
    return runner.telegram!.tick(runner.native,signal);
  }
  async function expire(run:string) {
    await pool.query("UPDATE jarvis_native_waits SET deadline=now()-interval '1 second' WHERE run=$1 AND kind='event'",[run]);
    await pool.query("UPDATE jarvis_runs SET due=now(),expires=now()-interval '1 second' WHERE id=$1",[run]);
    assert.equal(await runner.tick(),true);
  }
  async function retry(command:string) {
    await pool.query('UPDATE jarvis_native_telegram_outbox SET next_send=now() WHERE command=$1',[command]);
  }

  const document=await install('document');
  const search=await install('search');
  const select=await install('select');
  runner=fresh({...env,APP_CINEMA_ENABLED:'search'});
  const disabled=await start(document);
  assert.equal((await runner.view(disabled.run,actor)).step,'failed');
  assert.equal(await tick(),false);

  runner=fresh();
  await runner.cinema.setReplyRouteReady(false);
  const delivery=await start(document);
  assert.equal(await runner.tick(),true);
  assert.equal((await state(delivery.run)).status,'queued');
  assert.equal(await tick(),false);
  assert.equal(documents.length,0);
  await runner.cinema.setReplyRouteReady(true);
  abortAfterSend=new AbortController();
  assert.equal(await tick(abortAfterSend.signal),true);
  assert.equal(documents[0]?.files,1);
  assert.equal((await state(delivery.run)).status,'sending');
  const blocked=await pool.query<{delayed:boolean}>(
    "SELECT next_send>=now()+interval '55 seconds' AS delayed FROM jarvis_native_telegram_outbox WHERE command=$1",[delivery.command]);
  assert.equal(blocked.rows[0]?.delayed,true);
  assert.equal(await tick(),false);
  await filmobot('consume');
  await filmobot('restart');
  abortAfterSend=undefined;
  runner=fresh();
  await retry(delivery.command);
  const other=fresh();
  assert.deepEqual((await Promise.all([tick(),other.telegram!.tick(other.native)])).sort(),[false,true]);
  assert.deepEqual(documents.map(row=>row.command),[delivery.command,delivery.command]);
  assert.equal(documents[1]?.files,0);
  assert.equal((await state(delivery.run)).status,'awaiting');
  await retry(delivery.command);
  assert.equal(await tick(),true);
  assert.equal(documents[2]?.command,delivery.command);
  assert.equal(documents[2]?.files,0);
  await retry(delivery.command);
  assert.equal(await tick(),false);
  assert.equal((await state(delivery.run)).attempts,3);
  const receipt=documents[0]!.text;
  assert.equal(await webhook(receipt,2000,'invalid'),403);
  assert.equal(await webhook(receipt,2001),200);
  assert.equal(await webhook(receipt.replace(nativeDigest,'0'.repeat(64))),200);
  assert.equal((await runner.view(delivery.run,actor)).step,'wait');
  assert.equal(await webhook(receipt.replace(/ stored$/,' uncertain')),200);
  assert.equal((await state(delivery.run)).status,'uncertain');
  await retry(delivery.command);
  assert.equal(await tick(),false);
  await expire(delivery.run);
  assert.equal((await runner.view(delivery.run,actor)).step,'timeout');
  assert.equal(await webhook(receipt),200);
  assert.equal(await webhook(receipt),200);
  assert.equal((await runner.view(delivery.run,actor)).step,'stored');
  assert.deepEqual((await runner.history(delivery.run,actor)).filter(row=>row.step==='wait').map(row=>row.outcome),['timeout','late:stored']);
  assert.equal(await tick(),false);

  refuse=true;
  const rejected=await start(document);
  assert.equal(await runner.tick(),true);
  assert.equal(await tick(),true);
  assert.equal((await runner.view(rejected.run,actor)).step,'rejected');
  refuse=false;

  const find=await start(search);
  assert.equal(await tick(),true);
  const found=commands.at(-1)!;
  assert.equal(found.command,find.command);
  assert.equal(await webhook(found.text),200);
  assert.equal(await runner.tick(),true);
  assert.equal((await runner.view(find.run,actor)).step,'found');
  const remote=JSON.parse(found.text.slice('filmobot.cinema/1 '.length));
  remoteSearchId=remote.searchId;
  snapshotExpiry=new Date(Date.now()+90_000);
  const run=await runner.startPublished(select,actor,randomUUID());
  allowSnapshotRun=run;
  assert.ok(await runner.act(run,actor,'start','submit',{query:'Fixture'}));
  assert.equal(await runner.tick(),true);
  assert.equal(await runner.tick(),true);
  assert.equal(new Date((await state(run)).deadline).getTime(),snapshotExpiry.getTime());
  assert.equal(await tick(),true);
  const chosen=commands.at(-1)!;
  assert.equal(chosen.downloads,found.downloads+1);
  assert.equal(Object.keys(chosen.files).length,1);
  assert.equal(await webhook(chosen.text),200);
  assert.equal((await runner.view(run,actor)).step,'stored');
  assert.equal(await tick(),false);
  assert.equal(documents.length,3);
});

test('установленный граф Кино воспроизводит локальный, пустой и удалённый пути K01', {timeout:45_000}, async t=>{
  const pool=new Pool({connectionString:process.env.DATABASE_URL});
  t.after(()=>pool.end());
  await migrate(pool);
  await filmobot('consume');
  const nativeInfo=Buffer.from(info.toString().replace('fixture.bin','workflow.ts'));
  const nativeFile=Buffer.concat([Buffer.from('d4:info'),nativeInfo,Buffer.from('e')]);
  const nativeHash=createHash('sha1').update(nativeInfo).digest('hex');
  const nativeDigest=createHash('sha256').update(nativeFile).digest('hex');
  const legacyInfo=Buffer.from(info.toString().replace('fixture.bin','legacy2.bin'));
  const legacyFile=Buffer.concat([Buffer.from('d4:info'),legacyInfo,Buffer.from('e')]);
  const legacyHash=createHash('sha1').update(legacyInfo).digest('hex');
  const mirrors:string[]=[];
  const documents:{command:string;text:string;files:number;storedDigest:string|null}[]=[];
  const commands:{op:'search'|'select';command:string;text:string;downloads:number;files:Record<string,string>}[]=[];
  const foundPage='<table id="index"><tr><td>date</td><td><a href="/torrent/7/a">Fixture</a>'+
    '<a href="magnet:?xt=urn:btih:'+nativeHash+'">M</a></td><td>1 B</td>'+
    '<td><span class="green">1</span><span class="red">0</span></td></tr></table>';
  const search=(query:string,limit:number)=>searchReleases(query,limit,async url=>{
    mirrors.push(new URL(String(url)).hostname);
    if (query==='Empty') return new Response('<p>Результатов поиска 0</p><table id="index"></table>');
    if (query==='Broken') return new Response(null,{status:503});
    return new Response(query==='Previous revision' ? foundPage.replace(nativeHash,legacyHash) : foundPage);
  });
  let downloads=0;
  const download=(id:string,sum:string)=>downloadTorrent(id,sum,async()=>{
    if (sum===legacyHash) return new Response(Uint8Array.from(legacyFile));
    downloads++;
    return new Response(Uint8Array.from(nativeFile));
  });
  const local=new NativeCinemaLocal(pool,env,{search,download});
  const transport = {
    sendDocument: (...[bot,peer,command,sum,bytes,_,username,signal]:Parameters<typeof sendTorrentDocument>)=>
      sendTorrentDocument(bot,peer,command,sum,bytes,async(_url,init)=>{
        const form=init?.body as FormData;
        const attachment=form.get('document') as File;
        const caption=String(form.get('caption'));
        const [,wireId,wireDigest]=caption.split(' ');
        assert.equal(form.get('chat_id'),'2000');
        assert.equal(wireId,command);
        assert.equal(wireDigest,sum);
        const response=await filmobot('send',{command:wireId,digest:wireDigest,
          bytes:Buffer.from(await attachment.arrayBuffer()).toString('base64')});
        documents.push({command,...response});
        return Response.json({ok:true,result:{message_id:1,chat:{id:2000,type:'private'},caption,document:{file_id:'doc'}}});
      },username,signal),
    sendCommand: (...[bot,peer,command,_,username,signal]:Parameters<typeof sendCinemaCommand>)=>
      sendCinemaCommand(bot,peer,command,async(_url,init)=>{
        const body=init?.body as URLSearchParams;
        const text=body.get('text');
        assert.equal(body.get('chat_id'),'2000');
        const response=await filmobot('command',{text});
        commands.push({op:command.op,command:command.id,...response});
        return Response.json({ok:true,result:{message_id:1,chat:{id:2000,type:'private'},text}});
      },username,signal),
  };
  function fresh() {
    const telegram=new NativeCinemaTelegram(pool,local,env,transport);
    const options=nativeCinemaOptions(pool,env,local);
    const native=new NativeRuntime(pool,{...options,operations:[...(options.operations ?? []),...telegram.registrations()]});
    const oldCinema=new CinemaBridge(pool,env,{search,download,send:transport.sendDocument});
    return new Runner(pool,env,oldCinema,native,telegram);
  }
  let runner=fresh();
  await runner.cinema.setReplyRouteReady(true);
  const editor=new WorkflowEditor(pool,runner.native.registry);
  const original=await editor.read(cinemaWorkflowId);
  assert.equal(original.graph.schemaVersion,'jarvis.workflow/v1');
  const edit=await editor.write(cinemaWorkflowId,'draft',{
    revision:original.revision,version:original.version,graph:{...original.graph,title:'Кино с сохранённой правкой'},
  },'42');
  assert.ok('graph' in edit);
  const publishedLegacy=await editor.write(cinemaWorkflowId,'publish',{revision:edit.revision,version:edit.version},'42');
  assert.ok('graph' in publishedLegacy);
  const preservedDraft=await editor.write(cinemaWorkflowId,'draft',{
    revision:publishedLegacy.revision,version:publishedLegacy.version,
    graph:{...publishedLegacy.graph,title:'Черновик до переключения'},
  },'42');
  assert.ok('graph' in preservedDraft);
  const installed=await installCinema(pool,runner.native.registry);
  const current=await editor.read(cinemaWorkflowId);
  assert.equal(current.publishedRevision,publishedLegacy.revision);
  assert.equal(current.version,preservedDraft.version);
  assert.deepEqual(current.graph,preservedDraft.graph);
  assert.notEqual(current.publishedRevision,installed.revision);
  assert.ok(current.publishedRevision);
  const legacyRun=await runner.startPublished(cinemaWorkflowId,'42',randomUUID());
  await runner.act(legacyRun,'42','query','submit',{query:'Previous revision'});
  await drain();
  const legacyChoice=await runner.view(legacyRun,'42');
  assert.equal(legacyChoice.step,'choose');
  assert.equal(legacyChoice.revision,current.publishedRevision);
  await runner.act(legacyRun,'42','choose','select',{value:'rutor:7'});
  await drain();
  const legacyDoc=documents.shift()!;
  assert.equal(legacyDoc.files,1);
  assert.equal((await runner.view(legacyRun,'42')).step,'enqueue');
  await filmobot('consume');
  mirrors.length=0;

  await editor.changePublication(cinemaWorkflowId,'42','publish',{publishedRevision:current.publishedRevision,revision:installed.revision});
  runner=fresh();
  const {login,webhook}=await miniApp(t,pool,runner);
  const reducedMode=new Runner(pool,{...env,APP_CINEMA_ENABLED:'search'});
  await reducedMode.receiveCinemaUpdate({message:{chat:{type:'private',id:2000},
    from:{id:2000,is_bot:true},text:legacyDoc.text}});
  await drain();
  const recovered=await runner.view(legacyRun,'42');
  assert.equal(recovered.step,'submitted');
  assert.equal(recovered.revision,current.publishedRevision);
  assert.equal('receipt' in recovered && recovered.receipt,legacyDoc.command);
  await assert.rejects(runner.view(legacyRun,'43'),/Запуск не найден/);
  const draftAfterSwitch=await editor.read(cinemaWorkflowId);
  assert.equal(draftAfterSwitch.publishedRevision,installed.revision);
  assert.equal(draftAfterSwitch.version,preservedDraft.version);
  assert.deepEqual(draftAfterSwitch.graph,preservedDraft.graph);
  await editor.write(cinemaWorkflowId,'discard',{revision:draftAfterSwitch.revision,version:draftAfterSwitch.version},'42');
  const api=await login(42);
  const other=await login(43);
  const start=async(query:string)=>{
    const run=await api('/api/workflows/'+cinemaWorkflowId+'/runs',{requestId:randomUUID()});
    const path='/api/runs/'+run.id;
    assert.equal(run.revision,installed.revision);
    await api(path+'/actions',{step:'query',event:'submit',data:{query,stepId:run.stepId}});
    return {id:run.id,path};
  };
  async function drain() {
    for (let attempt=0; attempt<40; attempt++) if (!await runner.tick()) return;
    assert.fail('Native runner не дошёл до ожидания или результата.');
  }
  const send=()=>runner.telegram!.tick(runner.native);
  const age=async(runId:string,kind:'event'|'ui')=>{
    await pool.query("UPDATE jarvis_native_waits SET deadline=now()-interval '1 second' WHERE run=$1 AND kind=$2 AND status='open'",[runId,kind]);
    await pool.query('UPDATE jarvis_runs SET due=now() WHERE id=$1',[runId]);
    await drain();
  };
  const select=(path:string,stepId:string,value:string)=>api(path+'/actions',{step:'choose',event:'select',data:{stepId,value}});

  const localRun=await start('Local');
  await drain();
  const choice=await api(localRun.path);
  assert.equal(choice.step,'choose');
  assert.deepEqual(choice.choices,[{value:'rutor:7',label:'Fixture',details:{size:'1 B',seeds:1}}]);
  await Promise.all([select(localRun.path,choice.stepId,'rutor:7'),select(localRun.path,choice.stepId,'rutor:7')]);
  await drain();
  assert.equal((await api(localRun.path)).step,'wait-delivery');
  assert.equal(await send(),true);
  const doc=documents[0]!;
  assert.equal(doc.files,1);
  assert.equal(doc.storedDigest,nativeDigest);
  await filmobot('consume');
  await filmobot('restart');
  await pool.query('UPDATE jarvis_native_telegram_outbox SET next_send=now() WHERE command=$1',[doc.command]);
  runner=fresh();
  assert.equal(await send(),true);
  assert.equal(documents[1]!.command,doc.command);
  assert.equal(documents[1]!.files,0);
  assert.equal(downloads,1);
  await age(localRun.id,'event');
  assert.equal((await api(localRun.path)).step,'uncertain');
  assert.equal(await webhook(doc.text,2001),200);
  assert.equal((await api(localRun.path)).step,'uncertain');
  assert.equal(await webhook(doc.text),200);
  await drain();
  assert.equal((await api(localRun.path)).step,'submitted');
  assert.equal((await api(localRun.path)).receipt,doc.command);
  assert.equal(await webhook(doc.text),200);
  assert.equal(await send(),false);

  const empty=await start('Empty');
  await drain();
  assert.equal((await api(empty.path)).step,'empty');
  assert.equal(await send(),false);
  assert.equal(commands.length,0);

  const remote=await start('Broken');
  await drain();
  assert.deepEqual(mirrors,['rutor.is','rutor.is','rutor.is','rutor.info']);
  assert.equal((await api(remote.path)).step,'wait-search');
  assert.equal(await send(),true);
  assert.equal(commands[0]!.op,'search');
  assert.equal(await webhook(commands[0]!.text),200);
  await drain();
  const remoteChoice=await api(remote.path);
  assert.equal(remoteChoice.step,'choose');
  assert.equal(remoteChoice.choices[0].value,'rutor:17');
  await assert.rejects(other(remote.path+'/actions',{step:'choose',event:'select',data:{value:'rutor:17'}}),/404/);
  await select(remote.path,remoteChoice.stepId,'rutor:17');
  await drain();
  assert.equal(await send(),true);
  assert.equal(commands[1]!.op,'select');
  assert.deepEqual(commands[1]!.files,{'rutor-17.torrent':digest});
  assert.equal(await webhook(commands[1]!.text),200);
  await drain();
  assert.equal((await api(remote.path)).step,'submitted');
  assert.equal(commands.length,2);
  assert.equal(documents.length,2);
  assert.equal(downloads,1);

  const cancelled=await start('Cancellation');
  await drain();
  await api(cancelled.path+'/actions',{step:'choose',event:'cancel'});
  assert.equal((await api(cancelled.path)).step,'cancelled');
  const expired=await start('Expiry');
  await drain();
  await age(expired.id,'ui');
  assert.equal((await api(expired.path)).step,'expired');
  assert.equal(await send(),false);


  await t.test('K11.7: личный журнал сохраняет безопасную причину fallback после HTTP 503 на обоих зеркалах',async()=>{
    const history=await api(remote.path+'/history');
    const search=history.find((row:{step:string;outcome:string})=>row.step==='search' && row.outcome==='error');
    assert.ok(search,'Нативный шаг локального поиска должен остаться в личном журнале');
    assert.equal(search.detail,['rutor.is — Ошибка HTTP RuTor 503','rutor.info — Ошибка HTTP RuTor 503'].join('\n'));
  });

  for (const kind of ['search','delivery'] as const) {
    await t.test('K11.6: неотправленная команда сообщает о недоступности обратного маршрута · '+kind,async()=>{
      await runner.cinema.setReplyRouteReady(false);
      try {
        const before=[commands.length,documents.length];
        const run=await start(kind==='search'?'Broken':'Fixture route unavailable');
        await drain();
        if (kind==='delivery') {
          const choice=await api(run.path);
          assert.equal(choice.step,'choose');
          await select(run.path,choice.stepId,'rutor:7');
          await drain();
        }
        const wait=kind==='search'?'wait-search':'wait-delivery';
        const pending=await api(run.path);
        assert.equal(pending.step,wait);
        assert.equal(pending.transport.attempts,0);
        assert.equal(await send(),false);
        assert.deepEqual([commands.length,documents.length],before);
        await age(run.id,'event');
        const result=await api(run.path);
        assert.equal(result.status,'done');
        assert.equal(result.failure,'FILMOBOT_REPLY_ROUTE_UNAVAILABLE');
        assert.match(result.message,/обратн\S* маршрут/i);
        const history=await api(run.path+'/history');
        assert.ok(history.some((row:{step:string;outcome:string})=>row.step===wait &&
          row.outcome==='FILMOBOT_REPLY_ROUTE_UNAVAILABLE'));
        await runner.cinema.setReplyRouteReady(true);
        assert.equal(await send(),false);
        assert.deepEqual([commands.length,documents.length],before);
      } finally {
        await runner.cinema.setReplyRouteReady(true);
      }
    });
  }

  const docBeforeEdit=await editor.read(cinemaWorkflowId);
  assert.equal(docBeforeEdit.graph.schemaVersion,'jarvis.workflow/v2');
  const rewired={...docBeforeEdit.graph,edges:docBeforeEdit.graph.edges.map(edge=>
    edge.from.nodeId==='search' && edge.from.port==='empty' ? {...edge,to:{...edge.to,nodeId:'fallback-mode'}} : edge)};
  const draft=await editor.write(cinemaWorkflowId,'draft',{revision:docBeforeEdit.revision,version:docBeforeEdit.version,graph:rewired},'42');
  assert.ok('graph' in draft);
  const changed=await editor.write(cinemaWorkflowId,'publish',{revision:draft.revision,version:draft.version},'42');
  assert.ok('graph' in changed);
  const repeat=await api('/api/workflows/'+cinemaWorkflowId+'/runs',{requestId:randomUUID()});
  assert.equal(repeat.revision,changed.publishedRevision);
  assert.notEqual(repeat.revision,installed.revision);
  await api('/api/runs/'+repeat.id+'/actions',{step:'query',event:'submit',data:{query:'Empty'}});
  await drain();
  assert.equal(await send(),true);
  assert.deepEqual(commands.map(command=>command.op),['search','select','search']);
  assert.equal(await webhook(commands[2]!.text),200);
  await drain();
  assert.equal((await api('/api/runs/'+repeat.id)).step,'choose');
  assert.equal((await api(empty.path)).step,'empty');
  assert.equal((await api(empty.path)).revision,installed.revision);

  const emptyReplies=new Set<string>();
  for (let i=0; i<2; i++) {
    const run=await api('/api/workflows/'+cinemaWorkflowId+'/runs',{requestId:randomUUID()});
    const path='/api/runs/'+run.id;
    await api(path+'/actions',{step:'query',event:'submit',data:{query:'Empty'}});
    await drain();
    assert.equal(await send(),true);
    const dispatched=commands.at(-1)!;
    assert.equal(dispatched.op,'search');
    emptyReplies.add(dispatched.command);
    const response='filmobot.cinema/1 '+JSON.stringify({op:'search',id:dispatched.command,ok:true,
      searchId:randomUUID(),expiresAt:new Date(Date.now()+60_000).toISOString(),releases:[]});
    assert.equal(await webhook(response),200);
    await drain();
    assert.equal((await api(path)).step,'empty');
  }
  assert.equal(emptyReplies.size,2);

  await editor.changePublication(cinemaWorkflowId,'42','publish',{
    publishedRevision:changed.publishedRevision,revision:current.publishedRevision,
  });
  runner=fresh();
  const rollback=await runner.startPublished(cinemaWorkflowId,'42',randomUUID());
  assert.equal((await runner.view(rollback,'42')).revision,current.publishedRevision);
  assert.equal((await runner.view(repeat.id,'42')).revision,changed.publishedRevision);
  assert.equal((await runner.view(legacyRun,'42')).step,'submitted');
  assert.equal(documents.length,2);
});
