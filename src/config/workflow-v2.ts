import { z } from 'zod';
import { parse, type Shape } from './schema.ts';
import { WorkflowRegistry, workflowRegistry, type BlockDefinition, type WaitKind, type WorkflowOperation } from './workflow-registry.ts';
import {
  acceptsShape, nativeEdge, nativeNode, nativeWorkflow, resolveBlockContract, schemaFor,
  type NativeBindings, type NativeEdge, type NativeNode, type NativeWorkflow, type NodeContract,
} from './workflow-v2-schema.ts';

export type { NativeBindings, NativeEdge, NativeNode, NativeWorkflow, NodeContract } from './workflow-v2-schema.ts';

export class WorkflowCompileError extends Error {
  readonly file: string;
  readonly nodeId: string | undefined;
  readonly field: string;
  readonly port: string | undefined;

  constructor(file: string, nodeId: string | undefined, field: string, message: string, port?: string) {
    super([file, nodeId, field].filter(Boolean).join(': ') + ': ' + message);
    this.name = 'WorkflowCompileError';
    this.file = file;
    this.nodeId = nodeId;
    this.field = field;
    this.port = port;
  }
}

export type CompiledNativeNode = {
  readonly node: NativeNode;
  readonly definition: BlockDefinition;
  readonly contract: NodeContract;
  readonly operation?: WorkflowOperation;
  readonly input: Shape;
  readonly outputs: ReadonlyMap<string, Shape>;
  readonly transitions: ReadonlyMap<string, NativeEdge>;
  readonly incoming: readonly NativeEdge[];
};

export type CompiledNativeWorkflow = {
  readonly graph: NativeWorkflow;
  readonly entry: string;
  readonly order: readonly string[];
  readonly nodes: ReadonlyMap<string, CompiledNativeNode>;
};

export type NativeOutput = { port: string; value: Record<string, unknown> };
export type NativeStepResult =
  | ({ kind: 'output' } & NativeOutput)
  | { kind: 'wait'; wait: 'ui' | 'timer'; deadline: Date; payload?: Record<string, unknown> }
  | { kind: 'wait'; wait: 'event'; deadline: Date; correlationId: string; event: string; payload?: Record<string, unknown> };

export type NativeStepContext<Adapters extends object> = {
  runId: string;
  actorId: string;
  workflowId: string;
  revision: number;
  nodeId: string;
  commandId: string;
  requestId: string;
  deadline: Date;
  signal: AbortSignal;
  adapters: Adapters;
};

export type NativeStepHandler<Adapters extends object> = (
  node: CompiledNativeNode,
  input: Readonly<Record<string, unknown>>,
  context: NativeStepContext<Adapters>,
) => Promise<NativeStepResult> | NativeStepResult;

type Available = Map<string, string>;
type ConnectionProviderLookup = (id: string) => readonly string[] | undefined;

class Compiler {
  readonly nodes = new Map<string, CompiledNativeNode>();

  readonly file: string;
  readonly registry: WorkflowRegistry;
  readonly connectionProviders: ConnectionProviderLookup | undefined;

  constructor(file: string, registry: WorkflowRegistry, connectionProviders?: ConnectionProviderLookup) {
    this.file = file;
    this.registry = registry;
    this.connectionProviders = connectionProviders;
  }

  fail(nodeId: string | undefined, field: string, message: string, port?: string): never {
    throw new WorkflowCompileError(this.file, nodeId, field, message, port);
  }

  node(raw: unknown, index: number): CompiledNativeNode {
    const parsed = nativeNode.safeParse(raw);
    if (!parsed.success) {
      const nodeId = z.object({ nodeId: z.string() }).safeParse(raw);
      const issue = parsed.error.issues[0]!;
      this.fail(nodeId.success ? nodeId.data.nodeId : undefined, issue.path.join('.') || 'nodes.' + index, issue.message);
    }
    const node = parsed.data;
    const definition = this.registry.block(node.type, node.version);
    if (!definition) this.fail(node.nodeId, 'type/version', 'неизвестный тип блока ' + node.type + '@' + node.version);
    const at = this.file + ': ' + node.nodeId;
    let operation: WorkflowOperation | undefined;
    let contract: NodeContract = definition;
    try {
      parse(schemaFor(definition.configuration, at + '.config').check, node.config, at + '.config');
      if (node.type === 'operation.call' && node.version === 1) {
        const config = parse(z.object({
          provider: z.string(), operation: z.string(), operationVersion: z.number().int(),
        }), node.config, at + '.config');
        operation = this.registry.operation(config.provider, config.operation, config.operationVersion);
        if (!operation) {
          this.fail(node.nodeId, 'config.operation', 'неизвестная операция ' + config.provider + '/' + config.operation + '@' + config.operationVersion);
        }
        if (operation.connection === 'required' && !node.connectionId)
          this.fail(node.nodeId, 'connectionId', 'требуется подключение');
        contract = { ...operation, events: operation.events ?? [], errors: operation.errors ?? [] };
      } else if (node.version === 1) {
        contract = resolveBlockContract(node, definition, at);
      }
    } catch (error) {
      if (error instanceof WorkflowCompileError) throw error;
      if (!(error instanceof Error)) throw error;
      const location = error.message.slice(at.length + 1);
      const separator = location.indexOf(':');
      if (error.message.startsWith(at + '.') && separator > 0)
        this.fail(node.nodeId, location.slice(0, separator), location.slice(separator + 2));
      this.fail(node.nodeId, 'config', error.message);
    }
    if (node.connectionId) {
      if (!operation || operation.connection === 'none')
        this.fail(node.nodeId, 'connectionId', 'блок не принимает подключение');
      if (this.connectionProviders) {
        const providers = this.connectionProviders(node.connectionId);
        if (!providers) this.fail(node.nodeId, 'connectionId', 'неизвестное подключение ' + node.connectionId);
        if (!providers.includes(operation.provider))
          this.fail(node.nodeId, 'connectionId', 'подключение несовместимо с провайдером ' + operation.provider);
      }
    }
    const outputs = new Map<string, Shape>();
    for (const [port, output] of Object.entries(contract.outputs)) {
      try {
        outputs.set(port, schemaFor(output.schema, at + '.outputs.' + port));
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        this.fail(node.nodeId, 'outputs.' + port, error.message, port);
      }
    }
    return {
      node, definition, contract, ...(operation && { operation }),
      input: schemaFor(contract.input, at + '.input'),
      outputs, transitions: new Map(), incoming: [],
    };
  }

  edge(raw: unknown, index: number, entry: string): NativeEdge {
    const parsed = nativeEdge.safeParse(raw);
    if (!parsed.success) {
      const origin = z.object({ from: z.object({ nodeId: z.string(), port: z.string() }) }).safeParse(raw);
      const issue = parsed.error.issues[0]!;
      this.fail(origin.success ? origin.data.from.nodeId : undefined, issue.path.join('.') || 'edges.' + index,
        issue.message, origin.success ? origin.data.from.port : undefined);
    }
    const edge = parsed.data;
    const source = this.nodes.get(edge.from.nodeId);
    const destination = this.nodes.get(edge.to.nodeId);
    if (!source?.outputs.has(edge.from.port))
      this.fail(edge.from.nodeId, 'from.port', 'неизвестный выход ' + edge.from.port, edge.from.port);
    if (!destination)
      this.fail(edge.from.nodeId, 'to.nodeId', 'нет цели перехода ' + edge.to.nodeId, edge.from.port);
    if (destination.node.nodeId === entry)
      this.fail(source.node.nodeId, 'to.nodeId', 'переход в entry образует цикл', edge.from.port);
    if (source.transitions.has(edge.from.port))
      this.fail(source.node.nodeId, 'from.port', 'у выхода уже есть переход', edge.from.port);
    if (Boolean(destination.definition.merge) !== (edge.inputs !== undefined))
      this.fail(destination.node.nodeId, 'edge.inputs', destination.definition.merge
        ? 'слияние требует привязки на каждом ребре'
        : 'привязки на ребре допустимы только для слияния', edge.from.port);
    (source.transitions as Map<string, NativeEdge>).set(edge.from.port, edge);
    (destination.incoming as NativeEdge[]).push(edge);
    return edge;
  }

  order(entry: string): string[] {
    const reachable = new Set<string>([entry]);
    for (const nodeId of reachable) {
      const node = this.nodes.get(nodeId)!;
      for (const edge of node.transitions.values()) reachable.add(edge.to.nodeId);
    }
    for (const nodeId of this.nodes.keys()) if (!reachable.has(nodeId)) this.fail(nodeId, 'nodeId', 'недостижимый узел');

    const order = [entry];
    const counts = new Map([...this.nodes].map(([nodeId, node]) => [nodeId, node.incoming.length]));
    for (let index = 0; index < order.length; index++) {
      const node = this.nodes.get(order[index]!)!;
      for (const edge of node.transitions.values()) {
        const left = counts.get(edge.to.nodeId)! - 1;
        counts.set(edge.to.nodeId, left);
        if (left === 0) order.push(edge.to.nodeId);
      }
    }
    if (order.length !== this.nodes.size) {
      const blocked = new Set([...counts].filter(([, count]) => count > 0).map(([nodeId]) => nodeId));
      let node = this.nodes.get(blocked.values().next().value!)!;
      const seen = new Set<string>();
      for (;;) {
        seen.add(node.node.nodeId);
        const edge = node.incoming.find(candidate => blocked.has(candidate.from.nodeId))!;
        if (seen.has(edge.from.nodeId))
          this.fail(edge.from.nodeId, 'from.port', 'цикл в графе', edge.from.port);
        node = this.nodes.get(edge.from.nodeId)!;
      }
    }
    return order;
  }

  bindings(node: CompiledNativeNode, values: NativeBindings, available: Available, prefix: string, port?: string): void {
    const nodeId = node.node.nodeId;
    for (const key of node.input.required ?? []) {
      if (!Object.hasOwn(values, key)) this.fail(nodeId, prefix + '.' + key, 'обязательное поле не связано', port);
    }
    for (const [key, binding] of Object.entries(values)) {
      const at = prefix + '.' + key;
      const expected = node.input.properties?.get(key);
      if (!expected) this.fail(nodeId, at, 'неизвестное поле входа', port);
      if (binding.source === 'literal') {
        const result = expected.check.safeParse(binding.value);
        if (!result.success) this.fail(nodeId, at, 'несовместимое значение: ' + result.error.issues[0]!.message, port);
        continue;
      }
      if (binding.source === 'setting') {
        if (!['string', 'integer', 'boolean'].includes(expected.type))
          this.fail(nodeId, at, 'открытая настройка требует скалярного поля', port);
        continue;
      }
      const qualified = [binding.nodeId, binding.port, ...binding.path].join('.');
      if (available.get(binding.nodeId) !== binding.port)
        this.fail(nodeId, at, 'выход ' + qualified + ' недоступен на всех путях', port);
      let actual: Shape | undefined = this.nodes.get(binding.nodeId)!.outputs.get(binding.port);
      for (const segment of binding.path) {
        if (!actual?.required?.has(segment))
          this.fail(nodeId, at, 'поле ' + qualified + ' отсутствует или не гарантировано схемой', port);
        actual = actual.properties?.get(segment);
      }
      if (!actual || !acceptsShape(expected, actual))
        this.fail(nodeId, at, 'несовместимый тип или ограничения поля ' + qualified, port);
    }
  }

  validatePaths(order: readonly string[]): void {
    const inputs = new Map<string, Available>();
    for (const nodeId of order) {
      const node = this.nodes.get(nodeId)!;
      const before = inputs.get(nodeId) ?? new Map();
      if (node.definition.merge) {
        if (Object.keys(node.node.inputs).length)
          this.fail(nodeId, 'inputs', 'слияние получает привязки входов с выбранного ребра');
        if (node.incoming.length < 2)
          this.fail(nodeId, 'edge.inputs', 'слиянию нужны как минимум два входящих перехода');
      } else {
        this.bindings(node, node.node.inputs, before, 'inputs');
      }
      for (const edge of node.transitions.values()) {
        const target = this.nodes.get(edge.to.nodeId)!;
        const after = new Map(before);
        after.set(nodeId, edge.from.port);
        if (edge.inputs) this.bindings(target, edge.inputs, after, 'edge.inputs', edge.from.port);
        const seen = inputs.get(edge.to.nodeId);
        if (!seen) inputs.set(edge.to.nodeId, after);
        else {
          // Порт источника должен совпадать на всех путях, даже если ID узла один и тот же.
          for (const [source, port] of seen) if (after.get(source) !== port) seen.delete(source);
        }
      }
    }
  }
}

export function isNativeWorkflow(raw: unknown): boolean {
  return typeof raw === 'object' && raw !== null && 'schemaVersion' in raw && raw.schemaVersion === 'jarvis.workflow/v2';
}

export function compileNativeWorkflow(
  raw: unknown, registry: WorkflowRegistry = workflowRegistry, file = 'workflow',
  connectionProviders?: ConnectionProviderLookup,
): CompiledNativeWorkflow {
  const compiler = new Compiler(file, registry, connectionProviders);
  const parsed = nativeWorkflow.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    return compiler.fail(undefined, issue.path.join('.') || 'workflow', issue.message);
  }
  const { nodes: rawNodes, edges: rawEdges, ...header } = parsed.data;
  const triggers = new Set<string>();
  for (const trigger of header.triggers ?? []) {
    if (triggers.has(trigger.id)) compiler.fail(undefined, 'triggers', 'повтор ID ' + trigger.id);
    triggers.add(trigger.id);
  }
  for (const [index, value] of rawNodes.entries()) {
    const compiled = compiler.node(value, index);
    if (compiler.nodes.has(compiled.node.nodeId)) compiler.fail(compiled.node.nodeId, 'nodeId', 'повтор ID узла');
    compiler.nodes.set(compiled.node.nodeId, compiled);
  }
  if (!compiler.nodes.get(header.entry)?.definition.entry)
    compiler.fail(header.entry, 'entry', 'графу нужен входной блок');
  const edges = rawEdges.map((value, index) => compiler.edge(value, index, header.entry));
  for (const node of compiler.nodes.values()) {
    const { nodeId } = node.node;
    for (const [port, output] of Object.entries(node.contract.outputs)) {
      if (output.required && !node.transitions.has(port))
        compiler.fail(nodeId, 'from.port', 'отсутствует обязательный переход ' + port, port);
    }
    if (!node.definition.terminal && !node.transitions.size)
      compiler.fail(nodeId, 'from.port', 'путь должен завершаться конечным блоком');
    if (node.node.type === 'wait.reply' && node.node.config.lateReply === 'resume') {
      const destination = node.transitions.get('timeout')?.to.nodeId;
      const result = destination ? compiler.nodes.get(destination) : undefined;
      if (result?.node.type !== 'ui.result' || !result.definition.terminal || result.definition.wait || result.contract.effect !== 'none')
        compiler.fail(nodeId, 'from.port', 'при позднем возобновлении timeout ведёт на экран результата', 'timeout');
    }
  }
  const order = compiler.order(header.entry);
  compiler.validatePaths(order);
  const graph = { ...header, nodes: [...compiler.nodes.values()].map(compiled => compiled.node), edges };
  return { graph, entry: graph.entry, order, nodes: compiler.nodes };
}

export function snapshotNativeWorkflow(compiled: CompiledNativeWorkflow) {
  const blocks = new Set<BlockDefinition>();
  const operations = new Set<WorkflowOperation>();
  const contracts = [];
  for (const { node, definition, contract, operation } of compiled.nodes.values()) {
    blocks.add(definition);
    if (operation) operations.add(operation);
    const { input, outputs, effect, retry, capabilities, events, errors } = contract;
    contracts.push({ nodeId: node.nodeId, input, outputs, effect, retry, capabilities, events, errors });
  }
  return structuredClone({ graph: compiled.graph, blocks: [...blocks], operations: [...operations], contracts });
}

export type NativeWorkflowSnapshot = ReturnType<typeof snapshotNativeWorkflow>;

export function resolveNativeInput(
  node: CompiledNativeNode,
  outputs: ReadonlyMap<string, NativeOutput>,
  incoming?: NativeEdge,
  readSetting?: (name: string, shape: Shape) => unknown,
): Record<string, unknown> {
  let values = node.node.inputs;
  if (node.definition.merge) {
    const selected = incoming && node.incoming.find(edge =>
      edge.from.nodeId === incoming.from.nodeId && edge.from.port === incoming.from.port &&
      edge.to.nodeId === incoming.to.nodeId && edge.to.port === incoming.to.port);
    if (!selected?.inputs) throw new Error(node.node.nodeId + ': нет выбранного входящего ребра для слияния');
    values = selected.inputs;
  }
  const input: [string, unknown][] = [];
  for (const [name, binding] of Object.entries(values)) {
    if (binding.source === 'literal') {
      input.push([name, binding.value]);
      continue;
    }
    if (binding.source === 'setting') {
      if (!readSetting) throw new Error(node.node.nodeId + '.inputs.' + name + ': нет resolver открытых настроек');
      input.push([name, readSetting(binding.name, node.input.properties!.get(name)!)]);
      continue;
    }
    const output = outputs.get(binding.nodeId);
    if (output?.port !== binding.port) throw new Error(node.node.nodeId + '.inputs.' + name + ': нет выхода ' + binding.nodeId + '.' + binding.port);
    let value: unknown = output.value;
    for (const key of binding.path) {
      if (typeof value !== 'object' || value === null || !Object.hasOwn(value, key))
        throw new Error(node.node.nodeId + '.inputs.' + name + ': нет поля ' + key);
      value = (value as Record<string, unknown>)[key];
    }
    input.push([name, value]);
  }
  return parse(node.input.check, Object.fromEntries(input), node.node.nodeId + '.inputs') as Record<string, unknown>;
}

export function validateNativeOutput(node: CompiledNativeNode, port: string, output: unknown): NativeOutput {
  const at = node.node.nodeId + '.outputs.' + port;
  const schema = node.outputs.get(port);
  if (!schema) throw new Error(at + ': неизвестный выход');
  return { port, value: parse(schema.check, output, at) as Record<string, unknown> };
}

export function assertNativeWait(node: CompiledNativeNode, wait: WaitKind): void {
  if (node.definition.wait !== wait) throw new Error(node.node.nodeId + ': блок не поддерживает такое ожидание');
}
