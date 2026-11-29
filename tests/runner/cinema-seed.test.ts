import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { test, type TestContext } from 'node:test';
import { Pool } from 'pg';
import { installCinema, cinemaWorkflowId } from '../../src/cinema/install.ts';
import { WorkflowEditor } from '../../src/editor.ts';
import { Runner, WorkflowNotPublished } from '../../src/runner/engine.ts';
import { migrate } from '../../src/runner/storage.ts';

async function isolatedDatabase(t: TestContext) {
  const connectionString=process.env.DATABASE_URL!;
  const admin=new Pool({connectionString});
  const schema='cinema_seed_'+randomUUID().replaceAll('-','');
  await admin.query('CREATE SCHEMA '+schema);
  const pool=new Pool({connectionString,options:'-c search_path='+schema});
  t.after(async()=>{
    try {await pool.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');}
    finally {await admin.end();}
  });
  await migrate(pool);
  return pool;
}

test('двойная установка Кино создаёт один workflow и сохраняет состояние снятия', async t=>{
  const pool=await isolatedDatabase(t);
  const runner=new Runner(pool);
  const registry=runner.native.registry;
  const editor=new WorkflowEditor(pool,registry);
  const installed=await Promise.all([installCinema(pool,registry),installCinema(pool,registry)]);
  assert.deepEqual(installed,[{id:cinemaWorkflowId,revision:2},{id:cinemaWorkflowId,revision:2}]);
  assert.equal((await pool.query('SELECT workflow FROM jarvis_workflows')).rowCount,1);
  assert.equal((await pool.query('SELECT template FROM jarvis_workflow_templates')).rowCount,1);
  const versions=await editor.revisions(cinemaWorkflowId);
  assert.deepEqual(versions,[{revision:2,title:'Кино',description:'Поиск фильма и передача раздачи в uTorrent.',active:false,prepared:true},
    {revision:1,title:'Найти и скачать фильм',description:'',active:true,prepared:false}]);
  const oldRun=await runner.startPublished(cinemaWorkflowId,'42',randomUUID());
  assert.equal((await runner.view(oldRun,'42')).revision,1);
  await editor.changePublication(cinemaWorkflowId,'42','unpublish',{publishedRevision:1});
  const repeated=await installCinema(pool,registry);
  assert.deepEqual(repeated,installed[0]);
  assert.deepEqual(await editor.published(),[]);
  await assert.rejects(runner.startPublished(cinemaWorkflowId,'42',randomUUID()),WorkflowNotPublished);
  assert.equal((await runner.view(oldRun,'42')).revision,1);
});

test('установка подготавливает новую ревизию рядом с прежней правкой и черновиком', async t=>{
  const pool=await isolatedDatabase(t);
  const runner=new Runner(pool);
  const registry=runner.native.registry;
  const editor=new WorkflowEditor(pool,registry);
  await runner.publish('examples/services/filmobot.connection.json','examples/workflows/cinema-search.json');
  const original=await editor.read(cinemaWorkflowId);
  const saved=await editor.write(cinemaWorkflowId,'draft',{
    revision:original.revision,version:original.version,graph:{...original.graph,title:'Кино с правками'},
  },'42');
  assert.ok('graph' in saved);
  await editor.write(cinemaWorkflowId,'publish',{revision:1,version:saved.version},'42');
  const edited=await editor.read(cinemaWorkflowId);
  const draft=await editor.write(cinemaWorkflowId,'draft',{
    revision:edited.revision,version:edited.version,graph:{...edited.graph,title:'Черновик пользователя'},
  },'42');
  assert.ok('graph' in draft);
  const installed=await installCinema(pool,registry);
  assert.equal(installed.revision,3);
  const preserved=await editor.read(cinemaWorkflowId);
  assert.equal(preserved.publishedRevision,2);
  assert.equal(preserved.version,draft.version);
  assert.equal(preserved.base,2);
  assert.deepEqual(preserved.graph,draft.graph);
  const after=await editor.write(cinemaWorkflowId,'draft',{
    revision:preserved.revision,version:preserved.version,graph:{...preserved.graph,title:'Сохранён после установки'},
  },'42');
  assert.ok('graph' in after);
  const published=await editor.write(cinemaWorkflowId,'publish',{revision:2,version:after.version},'42');
  assert.ok('graph' in published);
  assert.equal(published.publishedRevision,4);
  assert.deepEqual(await installCinema(pool,registry),installed);
});

test('K11: обе команды CLI учитывают выключенное Кино после выбора v2 и отката на v1', async t => {
  const pool=await isolatedDatabase(t);
  const runner=new Runner(pool);
  const installed=await installCinema(pool,runner.native.registry,true);
  const cli=promisify(execFile);
  const args=(command:string)=>['src/run.ts',command,cinemaWorkflowId,'42'];
  const env={...process.env,PGOPTIONS:pool.options.options,APP_CINEMA_ENABLED:'false'};
  const runs=async()=>(await pool.query('SELECT id FROM jarvis_runs')).rowCount;
  const editor=new WorkflowEditor(pool,runner.native.registry);
  for (const revision of [installed.revision,1]) {
    if (revision===1) await editor.changePublication(cinemaWorkflowId,'42','publish',{
      revision,publishedRevision:installed.revision,
    });
    const before=await runs();
    for (const command of ['start','start-published']) {
      await assert.rejects(cli(process.execPath,args(command),{env}),{
        code:1,stderr:/Кино выключено/,
      });
      assert.equal(await runs(),before);
    }
    for (const command of ['start','start-published']) {
      const {stdout}=await cli(process.execPath,args(command),{env:{...env,APP_CINEMA_ENABLED:'true'}});
      assert.equal((await runner.view(JSON.parse(stdout),'42')).revision,revision);
    }
    assert.equal(await runs(),before!+2);
  }
});
