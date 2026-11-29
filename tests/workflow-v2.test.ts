import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { object, port, workflowRegistry, type WorkflowOperation } from '../src/config/workflow-registry.ts';
import {
  compileNativeWorkflow, resolveNativeInput, snapshotNativeWorkflow, validateNativeOutput,
  WorkflowCompileError, type NativeEdge, type NativeNode, type NativeWorkflow,
} from '../src/config/workflow-v2.ts';

const fixturePath = 'examples/workflows/branching-v2.json';
const fixture = await readFile(fixturePath, 'utf8');

function graph(): NativeWorkflow { return JSON.parse(fixture) as NativeWorkflow; }
function node(workflow: NativeWorkflow, nodeId: string): NativeNode {
  return workflow.nodes.find(item => item.nodeId === nodeId)!;
}
function edge(workflow: NativeWorkflow, nodeId: string, port: string): NativeEdge {
  return workflow.edges.find(item => item.from.nodeId === nodeId && item.from.port === port)!;
}
function ref(nodeId: string, port: string, ...path: string[]) {
  return { source: 'output', nodeId, port, path } as const;
}

test('граф v2 сливает данные только выбранной ветки и фиксирует контракт публикации', () => {
  const compiled = compileNativeWorkflow(graph());
  assert.equal(compiled.entry, 'query');
  assert.equal(compiled.nodes.get('route')!.transitions.get('archive')!.to.nodeId, 'remote');
  assert.equal(compiled.nodes.get('route')!.transitions.get('default')!.to.nodeId, 'local');
  for (const branch of ['remote', 'local']) {
    const producer = compiled.nodes.get(branch)!;
    const merge = compiled.nodes.get('merge')!;
    const data = { title: 'Солярис', source: branch };
    const output = validateNativeOutput(producer, 'mapped', data);
    const active = producer.transitions.get('mapped')!;
    assert.deepEqual(resolveNativeInput(merge, new Map([[branch, output]]), active), data);
    assert.throws(() => resolveNativeInput(merge, new Map([[branch, output]])), /входящего ребра/);
    const final = compiled.nodes.get('result')!;
    assert.deepEqual(resolveNativeInput(final, new Map([['merge', validateNativeOutput(merge, 'merged', data)]])), {
      message: data.title,
    });
  }
  const snapshot = snapshotNativeWorkflow(compiled);
  assert.deepEqual(JSON.parse(JSON.stringify(snapshot)), snapshot);
  snapshot.graph.nodes[0]!.config.title = 'Другая форма';
  assert.equal(compiled.nodes.get('query')!.node.config.title, 'Введите название');
  const submit = snapshot.contracts.find(contract => contract.nodeId === 'query')!.outputs.submit!;
  assert.deepEqual(submit.schema.properties.title, { type: 'string', minLength: 1, maxLength: 200 });
  assert.deepEqual(snapshot.graph.triggers, [{ id: 'manual', type: 'manual' }]);
  assert.throws(() => validateNativeOutput(compiled.nodes.get('query')!, 'submit', { title: '' }), /query.outputs.submit/);
  assert.throws(() => validateNativeOutput(compiled.nodes.get('route')!, 'other', {}), /route.outputs.other/);
});

test('компилятор v2 указывает узел, поле и выход ошибочного графа', () => {
  const cases: [string, (workflow: NativeWorkflow) => void, string, string, string?][] = [
    ['тип', workflow => { node(workflow, 'route').type = 'missing.type'; }, 'route', 'type/version'],
    ['версия', workflow => { node(workflow, 'route').version = 2; }, 'route', 'type/version'],
    ['цикл', workflow => {
      const route = node(workflow, 'route');
      const cases = route.config.cases as { port: string; equals: string }[];
      cases.push({ port: 'loop', equals: 'Рекурсия' });
      workflow.edges.push({ from: { nodeId: 'route', port: 'loop' }, to: { nodeId: 'route', port: 'in' } });
    }, 'route', 'from.port', 'loop'],
    ['неподключённый обязательный выход', workflow => {
      workflow.edges = workflow.edges.filter(item => item.from.port !== 'default');
    }, 'route', 'from.port', 'default'],
    ['неизвестный выход', workflow => { edge(workflow, 'route', 'default').from.port = 'missing'; }, 'route', 'from.port', 'missing'],
    ['дубликат перехода', workflow => { workflow.edges.push(edge(workflow, 'route', 'default')); }, 'route', 'from.port', 'default'],
    ['неверный merge input', workflow => {
      edge(workflow, 'remote', 'mapped').inputs!.title = { source: 'literal', value: 11 };
    }, 'merge', 'edge.inputs.title', 'mapped'],
    ['нет обязательного merge input', workflow => {
      delete edge(workflow, 'remote', 'mapped').inputs!.title;
    }, 'merge', 'edge.inputs.title', 'mapped'],
    ['поле только одной ветки', workflow => {
      node(workflow, 'result').inputs.message = ref('remote', 'mapped', 'title');
    }, 'result', 'inputs.message'],
    ['путь с другим портом того же узла', workflow => {
      node(workflow, 'result').inputs.message = ref('route', 'archive');
    }, 'result', 'inputs.message'],
    ['более строгие ограничения', workflow => {
      const form = node(workflow, 'query').config as { fields: { maxLength: number }[] };
      form.fields[0]!.maxLength = 250;
    }, 'remote', 'inputs.title'],
    ['недостижимый узел', workflow => {
      workflow.nodes.push({ ...node(workflow, 'result'), nodeId: 'unused' });
    }, 'unused', 'nodeId'],
    ['секрет как открытая настройка', workflow => {
      node(workflow, 'result').inputs.message = { source: 'setting', name: 'JARVIS_CRED_TELEGRAM__TOKEN' };
    }, 'result', 'inputs.message.name'],
  ];
  for (const [label, change, nodeId, field, portName] of cases) {
    const workflow = graph();
    change(workflow);
    assert.throws(() => compileNativeWorkflow(workflow, undefined, fixturePath), error => {
      assert.ok(error instanceof WorkflowCompileError);
      assert.deepEqual([error.file, error.nodeId, error.field, error.port], [fixturePath, nodeId, field, portName]);
      return true;
    }, label);
  }
});

test('операция зарегистрирована отдельно от workflow и проверяет версию, параметры, подключение и исходы', () => {
  const schema = object({ title: { type: 'string', minLength: 1, maxLength: 200 }, source: { type: 'string' } });
  const operation: WorkflowOperation = {
    provider: 'fixture.api', operation: 'lookup', version: 2, title: 'Поиск',
    input: object({ query: { type: 'string', minLength: 1, maxLength: 200 } }),
    outputs: { mapped: port('Найдено', schema), error: port('Ошибка', object({ code: { type: 'string' } })) },
    connection: 'required', effect: 'read', retry: 'safe', capabilities: ['catalog.lookup'], errors: ['LOOKUP_FAILED'],
  };
  const registry = workflowRegistry.withOperations([operation]);
  const workflow = graph();
  const call = node(workflow, 'remote');
  call.type = 'operation.call';
  call.connectionId = '4e64e534-0e93-4fff-ae83-3860e6c8c899';
  call.config = { provider: 'fixture.api', operation: 'lookup', operationVersion: 2 };
  call.inputs = { query: ref('query', 'submit', 'title') };
  workflow.nodes.push({ ...node(workflow, 'result'), nodeId: 'failed', inputs: {} });
  workflow.edges.push({ from: { nodeId: 'remote', port: 'error' }, to: { nodeId: 'failed', port: 'in' } });

  const expectedConnection = call.connectionId;
  const compiled = compileNativeWorkflow(workflow, registry, 'fixture',
    id => id === expectedConnection ? ['fixture.api'] : undefined);
  assert.throws(() => compileNativeWorkflow(workflow, registry, 'fixture', () => undefined),
    /remote: connectionId: неизвестное подключение/);
  assert.throws(() => compileNativeWorkflow(workflow, registry, 'fixture', () => ['other.api']),
    /remote: connectionId: подключение несовместимо/);
  assert.deepEqual(compiled.nodes.get('remote')!.operation, operation);
  assert.deepEqual(snapshotNativeWorkflow(compiled).operations, [operation]);
  assert.throws(() => compileNativeWorkflow(workflow), /remote.*неизвестная операция/);

  const second = structuredClone(workflow);
  second.id = 'second.graph';
  assert.equal(compileNativeWorkflow(second, registry).nodes.get('remote')!.operation?.version, 2);
  assert.throws(() => registry.withOperations([operation]), /уже зарегистрирована/);
  delete call.connectionId;
  assert.throws(() => compileNativeWorkflow(workflow, registry), /remote.*connectionId/);
  call.config.operationVersion = 1;
  assert.throws(() => compileNativeWorkflow(workflow, registry), /remote.*lookup@1/);
});

test('позднее возобновление допускается только после экрана результата', () => {
  const workflow = graph();
  const local = node(workflow, 'local');
  local.type = 'wait.reply';
  local.config = {
    event: 'fixture.reply', timeoutMs: 100, lateReply: 'resume',
    outcomes: { mapped: { title: 'Ответ', schema: {
      type: 'object', properties: {
        title: { type: 'string', minLength: 1, maxLength: 200 }, source: { type: 'string' },
      }, required: ['title', 'source'], additionalProperties: false,
    } } },
  };
  local.inputs = { correlationId: { source: 'literal', value: '4e64e534-0e93-4fff-ae83-3860e6c8c899' } };
  workflow.nodes.push({ ...node(workflow, 'result'), nodeId: 'timedOut', inputs: {} });
  workflow.edges.push({ from: { nodeId: 'local', port: 'timeout' }, to: { nodeId: 'timedOut', port: 'in' } });
  assert.deepEqual(compileNativeWorkflow(workflow).nodes.get('local')!.contract.events, ['fixture.reply']);

  edge(workflow, 'local', 'timeout').to.nodeId = 'remote';
  assert.throws(() => compileNativeWorkflow(workflow), /local.*timeout.*экран результата/);
});

test('открытая настройка v2 разрешается и проходит схему только при исполнении', () => {
  const workflow = graph();
  node(workflow, 'result').inputs.message = { source: 'setting', name: 'JARVIS_CFG_CINEMA__MESSAGE' };
  const result = compileNativeWorkflow(workflow).nodes.get('result')!;
  assert.throws(() => resolveNativeInput(result, new Map()), /resolver/);
  assert.throws(() => resolveNativeInput(result, new Map(), undefined, () => 11), /result.inputs/);
  assert.deepEqual(resolveNativeInput(result, new Map(), undefined, (name, shape) => {
    assert.equal(name, 'JARVIS_CFG_CINEMA__MESSAGE');
    assert.equal(shape.type, 'string');
    return 'Найдено';
  }), { message: 'Найдено' });
  for (const name of ['APP_TELEGRAM_BOT_TOKEN','JARVIS_CRED_TEST__API_KEY']) {
    node(workflow,'result').inputs.message={source:'setting',name};
    assert.throws(()=>compileNativeWorkflow(workflow),/result.*inputs.message.name/);
  }
});

test('CLI проверяет v2 без файла legacy-подключения', () => {
  const result = spawnSync(process.execPath, ['src/validate.ts', fixturePath], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /fixture\.branch \(v2\): проверено узлов — 6/);
});
