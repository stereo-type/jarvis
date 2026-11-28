import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { object, port, type WorkflowOperation } from '../../src/config/workflow-registry.ts';
import type { NativeNode, NativeWorkflow } from '../../src/config/workflow-v2.ts';
import { WorkflowEditor } from '../../src/editor.ts';
import { NativeRuntime, type NativeOperationRegistration } from '../../src/runner/native-runtime.ts';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Pool } from 'pg';
import { Runner } from '../../src/runner/engine.ts';
import { migrate } from '../../src/runner/storage.ts';

const exec = promisify(execFile);
const connection = 'examples/services/filmobot.connection.json';
const graph = 'examples/workflows/cinema-search.json';
const actor = '42';
const cli = async (...args: string[]) => {
  const result = await exec(process.execPath, ['src/run.ts', ...args]);
  return JSON.parse(result.stdout);
};
const fixture = async () => {
  const res = await fetch('http://filmobot:8080/fixture');
  return await res.json() as { files: number; history: number; requests: string[] };
};

test('PostgreSQL и Filmobot: перезапуск, конкуренция и восстановление незавершённой команды', { timeout: 90000 }, async t => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL! });
  t.after(() => pool.end());
  const runner = new Runner(pool);
  await migrate(pool);
  const name = 'cinema.search-and-download';
  const legacy = {
    graph: JSON.parse(await readFile(graph,'utf8')),
    config: JSON.parse(await readFile(connection,'utf8')),
    api: JSON.parse(await readFile('examples/services/filmobot.openapi.json','utf8')),
  };
  legacy.config.baseUrlEnv='FILMOBOT_BASE_URL';
  legacy.config.credential.tokenEnv='FILMOBOT_SERVICE_TOKEN';
  await pool.query('INSERT INTO jarvis_definitions(workflow,revision,snapshot) VALUES($1,1,$2)',[name,legacy]);
  await migrate(pool);
  await runner.publish(connection, graph);
  const persisted=await pool.query('SELECT snapshot FROM jarvis_definitions WHERE workflow=$1 AND revision=1',[name]);
  assert.deepEqual(persisted.rows[0].snapshot,legacy);
  async function waitForChoice() {
    const id = await runner.start(name, actor);
    assert.equal(await runner.act(id, actor, 'query', 'submit', { query: 'Фильм' }), true);
    for (let i=0; i<6; i++) {
      if (await cli('tick')) {
        const state=await runner.view(id,actor);
        if (state.step==='choose') return id;
        if (state.status==='done') break;
      } else {
        const {rows}=await pool.query<{delay:number}>(`SELECT greatest(0,extract(epoch FROM due-clock_timestamp())*1000)::integer AS delay
          FROM jarvis_runs WHERE id=$1`,[id]);
        await sleep(Math.min(rows[0]?.delay ?? 0,5000)+5);
      }
    }
    assert.fail('Выбор не открыт: '+JSON.stringify({view:await runner.view(id,actor),history:await runner.history(id,actor)}));
  }
  const run = await waitForChoice();
  const view = await cli('show', run, actor);
  assert.equal(view.step, 'choose');
  assert.equal(view.choices[0].value, 'rutor:1');
  await assert.rejects(runner.view(run,'99'), /Запуск не найден/);
  await assert.rejects(runner.act(run,actor,'choose','select',{value:'rutor:999'}), /Недопустимое/);

  const dir = await mkdtemp(join(tmpdir(),'jarvis-run-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const changed = JSON.parse(await readFile(graph,'utf8'));
  changed.title += ' v2';
  const next = join(dir,'graph.json');
  await writeFile(next, JSON.stringify(changed));
  await assert.rejects(runner.publish(connection,next),/Ревизия/);
  changed.revision = 2;
  await writeFile(next, JSON.stringify(changed));
  await runner.publish(connection,next);
  assert.deepEqual(await cli('show',run,actor),view);
  const click = () => cli('act',run,actor,'choose','select',JSON.stringify({value:'rutor:1'}));
  assert.deepEqual((await Promise.all([click(),click()])).sort(), [false,true]);
  await Promise.all([cli('tick'),cli('tick')]);
  const done = await cli('show',run,actor);
  assert.equal(done.step,'submitted');
  assert.equal(done.revision,1);
  assert.match(done.receipt,/^[a-f0-9-]{36}$/);
  const first = await fixture();
  assert.equal(first.files,1);
  assert.equal(first.history,1);
  assert.equal(first.requests.length,1);

  const interrupted = await waitForChoice();
  await runner.act(interrupted,actor,'choose','select',{value:'rutor:1'});
  await fetch('http://filmobot:8080/fixture', { method: 'POST' });
  const child = spawn(process.execPath,['src/run.ts','tick'],{stdio:'ignore'});
  const stopped = once(child,'exit');
  try {
    for (let i=0; i<100 && (await fixture()).files<2; i++) await sleep(40);
    assert.equal((await fixture()).files,2);
  } finally {
    child.kill('SIGKILL');
    await stopped;
  }
  // Сокращаем ожидание истечения lease после аварийного завершения процесса.
  await pool.query('UPDATE jarvis_runs SET due=now() WHERE id=$1 AND lease IS NOT NULL',[interrupted]);
  await cli('tick');
  const recovered = await cli('show',interrupted,actor);
  assert.equal(recovered.step,'submitted');
  assert.equal(recovered.revision,2);
  const replay = await fixture();
  assert.equal(replay.requests.length,3);
  assert.equal(replay.requests[1],replay.requests[2]);
  assert.notEqual(replay.requests[0],replay.requests[1]);
  assert.equal(replay.files,2);
  assert.equal(replay.history,2);

  const cancelled = await waitForChoice();
  await runner.act(cancelled,actor,'choose','cancel');
  assert.equal((await runner.view(cancelled,actor)).step,'cancelled');
  const expired = await waitForChoice();
  await pool.query("UPDATE jarvis_runs SET expires=now()-interval '1 second' WHERE id=$1",[expired]);
  await runner.tick();
  assert.equal((await runner.view(expired,actor)).step,'expired');
  assert.equal((await fixture()).files,2);

  const uncertain = await waitForChoice();
  await runner.act(uncertain,actor,'choose','select',{value:'rutor:2'});
  await fetch('http://filmobot:8080/fixture?fault=unavailable', { method: 'POST' });
  for (let attempt=1; attempt<=3; attempt++) {
    await runner.tick();
    if (attempt < 3) {
      const pending = await pool.query('SELECT due > now() + interval \'3 seconds\' AS delayed FROM jarvis_runs WHERE id=$1',[uncertain]);
      assert.equal(pending.rows[0].delayed,true);
      await pool.query('UPDATE jarvis_runs SET due=now() WHERE id=$1',[uncertain]);
    }
  }
  assert.equal((await runner.view(uncertain,actor)).step,'uncertain');
  const attempts = (await runner.history(uncertain,actor)).filter(row => row.step === 'enqueue');
  assert.deepEqual(attempts.map(row => row.attempt),[1,2,3]);
  assert.equal(new Set(attempts.map(row => row.request)).size,3);
  const final = await fixture();
  assert.equal(final.files,3);
  assert.equal(final.history,3);
  assert.equal(new Set(final.requests.slice(-3)).size,1);
  assert.ok(attempts.every(row => row.command === final.requests.at(-1)));
});

const lookupOperation: WorkflowOperation = {
  provider: 'fixture.catalog', operation: 'lookup', version: 1, title: 'Fixture поиска',
  input: object({ title: { type: 'string', minLength: 1, maxLength: 200 } }),
  outputs: { sent: port('Команда принята', object({ correlationId: { type: 'string', format: 'uuid' } })) },
  connection: 'none', effect: 'external', retry: 'idempotent', capabilities: [], events: ['lookup.reply'],
};

async function nativeFixture(): Promise<NativeWorkflow> {
  const workflow = JSON.parse(await readFile('examples/workflows/branching-v2.json','utf8')) as NativeWorkflow;
  const remote = workflow.nodes.find(node => node.nodeId === 'remote')!;
  const schema = remote.config.schema!;
  remote.type = 'operation.call';
  remote.config = { provider: lookupOperation.provider, operation: lookupOperation.operation, operationVersion: 1 };
  delete remote.inputs.source;
  const waiting: NativeNode = {
    nodeId: 'waiting', type: 'wait.reply', version: 1, position: [510, 140],
    config: { event: 'lookup.reply', timeoutMs: 120_000, lateReply: 'resume', outcomes: { mapped: { title: 'Ответ', schema } } },
    inputs: { correlationId: { source: 'output', nodeId: 'remote', port: 'sent', path: ['correlationId'] } },
  };
  const timedOut: NativeNode = {
    nodeId: 'timedOut', type: 'ui.result', version: 1, position: [690, 200],
    config: { title: 'Истёк срок' }, inputs: {},
  };
  const timer: NativeNode = {
    nodeId: 'timer', type: 'wait.timer', version: 1, position: [330, -180], config: { timeoutMs: 60_000 }, inputs: {},
  };
  workflow.nodes.push(waiting, timedOut, timer);
  const edge = workflow.edges.find(edge => edge.from.nodeId === 'remote')!;
  edge.from.nodeId = 'waiting';
  for (const binding of Object.values(edge.inputs!)) if (binding.source === 'output') binding.nodeId = 'waiting';
  workflow.edges.find(edge => edge.from.nodeId === 'route' && edge.from.port === 'default')!.to.nodeId = 'timer';
  workflow.edges.push(
    { from: { nodeId: 'remote', port: 'sent' }, to: { nodeId: 'waiting', port: 'in' } },
    { from: { nodeId: 'waiting', port: 'timeout' }, to: { nodeId: 'timedOut', port: 'in' } },
    { from: { nodeId: 'timer', port: 'elapsed' }, to: { nodeId: 'local', port: 'in' } },
  );
  return workflow;
}

test('native PostgreSQL: один логический вызов, ранний inbox, timeout и позднее возобновление', { timeout: 45_000 }, async t => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL! });
  t.after(() => pool.end());
  await migrate(pool);
  const workflow = await nativeFixture();
  const interrupted = new AbortController();
  let enter!: () => void;
  let resume!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const release = new Promise<void>(resolve => { resume = resolve; });
  const effects = new Set<string>();
  const calls: { commandId: string; requestId: string }[] = [];
  let expectations = 0;
  const response = (command: string, eventId = 'telegram:101') => ({
    command, event: 'lookup.reply', eventId, port: 'mapped', value: { title: 'Архив', source: 'remote' },
  });
  const registration: NativeOperationRegistration = {
    operation: lookupOperation,
    expect: () => { expectations++; return { event: 'lookup.reply', timeoutMs: 120_000 }; },
    execute: async (_node,input,context) => {
      const { commandId, requestId } = context;
      calls.push({ commandId, requestId });
      effects.add(commandId);
      assert.deepEqual(input, { title: 'Архив' });
      const intent = await native.command(commandId);
      assert.equal(intent?.actorId, actor);
      assert.equal(intent?.workflowId, workflow.id);
      assert.equal(intent?.revision, 1);
      assert.equal(intent?.expectedReply?.event, 'lookup.reply');
      assert.deepEqual(intent?.expectedReply?.deadline, context.expectedReply?.deadline);
      if (calls.length === 1) {
        enter();
        await release;
        assert.equal(await native.receive({ ...response(commandId), event: 'wrong.event' }), 'ignored');
        assert.equal(await native.receive({ ...response(commandId), value: { title: 23 } }), 'ignored');
        assert.equal(await native.receive(response(commandId)), 'accepted');
        interrupted.abort();
      }
      return { kind: 'output', port: 'sent', value: { correlationId: commandId } };
    },
  };
  const native = new NativeRuntime(pool, { operations: [registration] });
  const worker = new Runner(pool, undefined, undefined, native);
  const another = new Runner(pool, undefined, undefined, new NativeRuntime(pool, { operations: [registration] }));
  const editor = new WorkflowEditor(pool, native.registry);
  const draft = await editor.create({ id: workflow.id, title: workflow.title, schemaVersion: workflow.schemaVersion });
  await editor.write(workflow.id,'draft',{ revision: draft.revision, version: draft.version, graph: workflow },actor);
  const ready = await editor.read(workflow.id);
  await editor.write(workflow.id,'publish',{ revision: ready.revision, version: ready.version },actor);
  const catalog = await editor.published(workflow.id);
  assert.equal(catalog.revision, 1);

  async function start(title: string) {
    const key = randomUUID();
    const run = await worker.startPublished(workflow.id, actor, key);
    assert.equal(await another.startPublished(workflow.id, actor, key), run);
    const form = await native.view(run, actor);
    assert.equal(form.type, 'ui.form');
    const submit = () => worker.act(run,actor,'query','submit',{ title, stepId: form.stepId });
    assert.deepEqual((await Promise.all([submit(),submit()])).sort(), [false,true]);
    await assert.rejects(worker.view(run,'99'), /Запуск не найден/);
    assert.equal(await worker.tick(), true);
    return run;
  }
  const first = await start('  Архив  ');
  const pending = worker.tick(interrupted.signal);
  try {
    await Promise.race([entered, pending.then(() => { throw new Error('Worker не вызвал адаптер'); })]);
    assert.equal(await another.tick(), false);
  } finally {
    resume();
  }
  assert.equal(await pending, true);
  assert.equal((await worker.view(first,actor)).step, 'remote');
  await pool.query('UPDATE jarvis_runs SET due=now() WHERE id=$1 AND lease IS NOT NULL',[first]);
  assert.equal(await another.tick(), true);
  assert.equal(await another.tick(), true);
  assert.equal(await another.tick(), true);
  const early = await worker.view(first,actor);
  assert.equal(early.step, 'result');
  assert.equal(early.status, 'done');
  assert.equal(early.revision, 1);
  assert.equal((await native.view(first,actor) as {message?:string}).message, 'Архив');
  assert.equal(calls[0]!.commandId, calls[1]!.commandId);
  assert.notEqual(calls[0]!.requestId, calls[1]!.requestId);
  assert.equal(effects.size, 1);
  assert.equal(expectations, 1);
  assert.equal(await native.receive(response(calls[0]!.commandId)), 'duplicate');
  const audit = await worker.history(first,actor);
  assert.deepEqual(audit.filter(attempt => attempt.step === 'remote').map(attempt => attempt.outcome), ['LEASE_EXPIRED','sent']);
  assert.equal(audit.filter(attempt => attempt.step === 'waiting' && attempt.outcome === 'mapped').length, 1);

  const late = await start('Архив');
  assert.equal(await worker.tick(), true);
  assert.equal(await worker.tick(), true);
  assert.equal((await worker.view(late,actor)).step, 'waiting');
  await pool.query("UPDATE jarvis_native_waits SET deadline=now()-interval '1 second' WHERE run=$1 AND kind='event'",[late]);
  await pool.query("UPDATE jarvis_runs SET due=now(),expires=now()-interval '1 second' WHERE id=$1",[late]);
  await worker.tick();
  assert.equal((await worker.view(late,actor)).step, 'timedOut');
  const lateReply = response(calls[2]!.commandId, 'telegram:102');
  assert.equal(await native.receive(lateReply), 'accepted');
  assert.equal(await native.receive(lateReply), 'duplicate');
  assert.equal((await worker.view(late,actor)).step, 'merge');
  await worker.tick();
  assert.equal((await worker.view(late,actor)).step, 'result');
  const lateTrace = await worker.history(late,actor);
  assert.deepEqual(lateTrace.filter(attempt => attempt.step === 'waiting').map(attempt => attempt.outcome), ['timeout','late:mapped']);

  const timer = await start('Солярис');
  await worker.tick();
  assert.equal((await native.view(timer,actor)).status, 'waiting');
  assert.equal(await another.tick(), false);
  await pool.query("UPDATE jarvis_native_waits SET deadline=now()-interval '1 second' WHERE run=$1 AND kind='timer'",[timer]);
  await pool.query("UPDATE jarvis_runs SET due=now(),expires=now()-interval '1 second' WHERE id=$1",[timer]);
  for (let i=0;i<3;i++) assert.equal(await worker.tick(), true);
  assert.equal((await native.view(timer,actor) as {message?:string}).message, 'Солярис');

  const isolated = await native.startTest({ ...workflow, id: 'fixture.draft' }, actor, {
    remote: { port: 'sent', value: { correlationId: randomUUID() } },
    waiting: { port: 'mapped', value: { title: 'Из fixture', source: 'test' } },
  });
  await worker.act(isolated,actor,'query','submit',{ title: 'Архив' });
  for (let i=0;i<4;i++) assert.equal(await worker.tick(), true);
  assert.equal((await native.view(isolated,actor) as {message?:string}).message, 'Из fixture');
  assert.equal((await native.view(isolated,actor)).mode, 'test');
  assert.equal((await worker.listRuns(actor,'fixture.draft',20,null)).runs.length, 0);
  assert.equal(calls.length, 3);
});
