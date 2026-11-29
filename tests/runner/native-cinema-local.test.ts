import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { NativeCinemaLocal } from '../../src/cinema/native-local.ts';
import { nativeCinemaOptions } from '../../src/cinema/native-options.ts';
import { installCinema } from '../../src/cinema/install.ts';
import { NativeRuntime } from '../../src/runner/native-runtime.ts';
import { searchReleases, downloadTorrent } from '../../src/cinema/rutor.ts';
import { Runner } from '../../src/runner/engine.ts';
import { migrate } from '../../src/runner/storage.ts';

const workflowId='cinema.search-and-download';
const info=Buffer.from('d6:lengthi1e4:name11:fixture.bin12:piece lengthi16384e6:pieces20:01234567890123456789e');
const torrent=Buffer.concat([Buffer.from('d4:info'),info,Buffer.from('e')]);
const infoHash=createHash('sha1').update(info).digest('hex');
const sha256=createHash('sha256').update(torrent).digest('hex');
const full={APP_CINEMA_ENABLED:'true'};

test('локальные операции различают исход поиска и хранят раздачу и файл в scope run', async t => {
  const pool=new Pool({connectionString:process.env.DATABASE_URL});
  t.after(()=>pool.end());
  await migrate(pool);
  const runner=new Runner(pool);
  await runner.publish('examples/services/filmobot.connection.json','examples/workflows/cinema-search.json');
  const runId=await runner.start(workflowId,'42');
  const foreignRunId=await runner.start(workflowId,'42');
  const scope={runId,actorId:'42',workflowId,revision:1,commandId:randomUUID()};
  const mirrors: string[]=[];
  let downloadCalls=0;
  let oversized=false;
  let content=torrent;
  const foundPage='<table id="index"><tr><td>date</td><td><a href="/torrent/7/a">Fixture</a>'+
    '<a href="magnet:?xt=urn:btih:'+infoHash+'">M</a></td><td>1 B</td>'+
    '<td><span class="green">2</span><span class="red">0</span></td></tr></table>';
  const adapters={
    search:(query:string,limit:number)=>searchReleases(query,limit,async url=>{
      mirrors.push(new URL(String(url)).hostname);
      if (query==='Empty') return new Response('<p>Результатов поиска 0</p><table id="index"></table>');
      if (query==='Broken') return new Response(null,{status:503});
      return new Response(foundPage);
    }),
    download:(id:string,hash:string)=>downloadTorrent(id,hash,async()=>{
      downloadCalls++;
      return new Response(Uint8Array.from(content),oversized ? {headers:{'content-length':String(16*1024*1024+1)}} : {});
    }),
  };
  const local=new NativeCinemaLocal(pool,full,adapters);
  const disabled=new NativeCinemaLocal(pool,{APP_CINEMA_ENABLED:'false'},adapters);
  assert.deepEqual(await disabled.search({query:'Fixture'},scope),{kind:'output',port:'error',value:{code:'CINEMA_DISABLED'}});
  assert.deepEqual(mirrors,[]);
  assert.deepEqual(await local.search({query:'Empty'},scope),{kind:'output',port:'empty',value:{}});
  assert.deepEqual(mirrors,['rutor.is']);
  const broken=await local.search({query:'Broken'},scope);
  assert.equal(broken.kind,'output');
  assert.equal(broken.port,'error');
  assert.equal(broken.value.code,'RUTOR_HTTP_503');
  assert.deepEqual(mirrors.slice(1),['rutor.is','rutor.info']);
  assert.equal((await local.search({query:'Fixture',limit:6},scope)).kind,'output');
  const found=await local.search({query:'Fixture',limit:1},scope);
  assert.equal(found.kind,'output');
  assert.equal(found.port,'found');
  const store=await local.save({node:{config:{source:'local'}}},found.value,scope);
  assert.equal(store.port,'saved');
  const choice={runId,actorId:'42',snapshotId:scope.commandId};
  assert.deepEqual(await local.choices(choice),[{value:'rutor:7',label:'Fixture',details:{size:'1 B',seeds:2}}]);
  assert.deepEqual(await local.choices({...choice,actorId:'43'}),[]);
  assert.deepEqual(await local.choices({...choice,runId:foreignRunId}),[]);
  const selected={snapshotId:choice.snapshotId,releaseId:'rutor:7'};
  const fetchScope={...scope,commandId:randomUUID()};

  const searchOnly=new NativeCinemaLocal(pool,{APP_CINEMA_ENABLED:'search'},adapters);
  assert.deepEqual((await searchOnly.fetch(selected,fetchScope)).value,{code:'HANDOFF_DISABLED'});
  assert.deepEqual((await local.fetch({...selected,releaseId:'rutor:8'},fetchScope)).value,{code:'INVALID_SELECTION'});
  assert.deepEqual((await local.fetch(selected,{...fetchScope,runId:foreignRunId})).value,{code:'SELECTION_EXPIRED'});
  assert.equal(downloadCalls,0);
  content=Buffer.from(torrent.toString().replace('fixture.bin','changed.bin'));
  assert.deepEqual((await local.fetch(selected,fetchScope)).value,{code:'TORRENT_UNAVAILABLE'});
  content=torrent;
  oversized=true;
  assert.deepEqual((await local.fetch(selected,fetchScope)).value,{code:'TORRENT_UNAVAILABLE'});
  oversized=false;
  const fetched=await local.fetch(selected,fetchScope);
  const artifactRef=fetchScope.commandId;
  assert.deepEqual(fetched,{kind:'output',port:'fetched',value:{artifactRef,sha256,size:torrent.length}});
  assert.deepEqual(await local.fetch(selected,fetchScope),fetched);
  assert.equal(downloadCalls,3);
  assert.equal((await local.artifact({...scope,artifactRef}))?.sha256,sha256);
  assert.deepEqual((await local.artifact({...scope,artifactRef}))?.bytes,torrent);
  assert.equal(await local.artifact({...scope,actorId:'43',artifactRef}),undefined);
  await pool.query("UPDATE jarvis_native_cinema_choices SET expires=now()-interval '1 second' WHERE id=$1",[choice.snapshotId]);
  assert.deepEqual((await local.fetch(selected,{...fetchScope,commandId:randomUUID()})).value,{code:'SELECTION_EXPIRED'});
  assert.equal(downloadCalls,3);
});

test('одинаковый поиск возобновляет незавершённый run только своего actor', async t => {
  const pool=new Pool({connectionString:process.env.DATABASE_URL});
  t.after(()=>pool.end());
  await migrate(pool);
  const runner=new Runner(pool);
  await runner.publish('examples/services/filmobot.connection.json','examples/workflows/cinema-search.json');
  const start=async(actorId:string)=>({runId:await runner.start(workflowId,actorId),actorId,
    workflowId,revision:1,commandId:randomUUID()});
  const [first,replay,other]=await Promise.all([start('42'),start('42'),start('43')]);
  let requests=0;
  const local=new NativeCinemaLocal(pool,full,{
    search:async()=>{requests++;return [];},
    download:async()=>{throw new Error('unexpected download');},
  });
  assert.equal((await local.search({query:'  СОЛЯРИС  ',dedupe:true},first)).kind,'output');
  assert.deepEqual(await local.search({query:'Солярис',dedupe:true},replay),{kind:'resume',runId:first.runId});
  assert.equal((await local.search({query:'Солярис',dedupe:true},other)).kind,'output');
  assert.equal(requests,2);
  await pool.query("UPDATE jarvis_runs SET status='done' WHERE id=$1",[first.runId]);
  assert.equal((await local.search({query:'Солярис',dedupe:true},await start('42'))).kind,'output');
  assert.equal(requests,3);
});

test('K11: выбор из snapshot с одним соединением принимается один раз', async t => {
  const pool = new Pool({connectionString:process.env.DATABASE_URL,max:1,connectionTimeoutMillis:800});
  await migrate(pool);
  const local = new NativeCinemaLocal(pool,full,{
    search:async()=>[{releaseId:'rutor:7',title:'Fixture',size:'1 B',seeds:2,leeches:0,infoHash}],
    download:async()=>{throw new Error('unexpected download');},
  });
  const runner = new Runner(pool,full);
  const {revision} = await installCinema(pool,runner.native.registry,true);
  // Этот стенд также проверяет v1 и ранее мог зарегистрировать его в каталоге.
  const publication = await pool.query<{published_revision:number|null}>(
    'SELECT published_revision FROM jarvis_workflows WHERE workflow=$1',[workflowId]);
  t.after(async()=>{
    try {
      await pool.query('UPDATE jarvis_workflows SET published_revision=$2 WHERE workflow=$1',
        [workflowId,publication.rows[0]!.published_revision]);
    } finally {
      await pool.end();
    }
  });
  await pool.query('UPDATE jarvis_workflows SET published_revision=$2 WHERE workflow=$1',[workflowId,revision]);
  const native = new NativeRuntime(pool,nativeCinemaOptions(pool,full,local));
  const id = await runner.startPublished(workflowId,'51');
  const form = await native.view(id,'51');
  assert.equal(await native.act(id,'51',form.step,'submit',{query:'Проверка пула',stepId:form.stepId}),true);
  for (let step=0; step<12 && (await native.view(id,'51')).status==='ready'; step++) {
    assert.equal(await native.tick(),true);
  }
  const choice = await native.view(id,'51');
  assert.equal(choice.type,'ui.choice');
  assert.equal(choice.status,'waiting');
  assert.deepEqual('choices' in choice && choice.choices?.map(row=>row.value),['rutor:7']);
  const data = {value:'rutor:7',stepId:choice.stepId};
  assert.equal(await native.act(id,'51',choice.step,'select',data),true);
  assert.equal(await native.act(id,'51',choice.step,'select',data),false);
  const attempts = await pool.query('SELECT 1 FROM jarvis_attempts WHERE run=$1 AND outcome=$2 AND step=$3',
    [id,'select',choice.step]);
  assert.equal(attempts.rowCount,1);
  assert.notEqual((await native.view(id,'51')).step,choice.step);
});
