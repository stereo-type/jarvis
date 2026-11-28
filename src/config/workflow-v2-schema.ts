import { z } from 'zod';
import { id, parse, readShape, type Shape } from './schema.ts';
import { checkObjectSchema, object, port, positiveVersion, qualifiedName, type BlockDefinition, type ObjectSchema, type OutputPort } from './workflow-registry.ts';

type JsonValue = null | boolean | string | number | JsonValue[] | { [key: string]: JsonValue };
const jsonValue: z.ZodType<JsonValue> = z.lazy(() => z.union([
  z.null(), z.boolean(), z.string(), z.number().finite(), z.array(jsonValue), z.record(jsonValue),
]));

const label = z.string().trim().min(1);
const connectionId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/);

const binding = z.discriminatedUnion('source', [
  z.object({ source: z.literal('literal'), value: jsonValue }).strict(),
  z.object({ source: z.literal('output'), nodeId: id, port: id, path: z.array(z.string().min(1)).max(32) }).strict(),
  z.object({ source: z.literal('setting'), name: z.string().regex(/^JARVIS_CFG_[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*__[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/) }).strict(),
]);

export const nativeNode = z.object({
  nodeId: id,
  type: qualifiedName,
  version: positiveVersion,
  position: z.tuple([z.number().finite(), z.number().finite()]),
  config: z.record(jsonValue),
  inputs: z.record(id, binding),
  connectionId: connectionId.optional(),
}).strict();

export const nativeEdge = z.object({
  from: z.object({ nodeId: id, port: id }).strict(),
  to: z.object({ nodeId: id, port: z.literal('in') }).strict(),
  inputs: z.record(id, binding).optional(),
}).strict();

const trigger = z.discriminatedUnion('type', [
  z.object({ id, type: z.literal('manual') }).strict(),
  z.object({ id, type: z.literal('event'), event: qualifiedName, version: positiveVersion, connectionId }).strict(),
]);

export const nativeWorkflow = z.object({
  schemaVersion: z.literal('jarvis.workflow/v2'),
  id: qualifiedName,
  title: label,
  entry: id,
  nodes: z.array(z.unknown()).min(1),
  edges: z.array(z.unknown()),
  triggers: z.array(trigger).optional(),
}).strict();

export type NativeNode = z.infer<typeof nativeNode>;
export type NativeEdge = z.infer<typeof nativeEdge>;
export type NativeBindings = NativeNode['inputs'];
export type NativeWorkflow = Omit<z.infer<typeof nativeWorkflow>, 'nodes' | 'edges'> & {
  nodes: NativeNode[];
  edges: NativeEdge[];
};

export type NodeContract = Pick<BlockDefinition, 'input' | 'outputs' | 'effect' | 'retry' | 'capabilities' | 'events' | 'errors'>;

const formFields = z.array(z.object({
  key: id,
  label,
  minLength: z.number().int().nonnegative().safe().optional(),
  maxLength: positiveVersion.optional(),
  trim: z.boolean().optional(),
}).strict()).min(1);

const switchCases = z.array(z.object({
  port: id,
  equals: z.union([z.string(), z.boolean(), z.number().int().safe()]),
}).strict()).min(1);

const waitReplyConfig = z.object({
  event: qualifiedName,
  timeoutMs: positiveVersion,
  lateReply: z.enum(['resume', 'reconcile']).optional(),
  outcomes: z.record(id, z.object({ title: label, schema: z.unknown() }).strict()),
}).strict();

function formContract(node: NativeNode, definition: BlockDefinition, at: string): NodeContract {
  const fields = parse(formFields, node.config.fields, at + '.config.fields');
  const properties = new Map<string, Record<string, unknown>>();
  for (const field of fields) {
    if (properties.has(field.key)) throw new Error(at + '.config.fields: повтор поля ' + field.key);
    properties.set(field.key, {
      type: 'string',
      ...(field.minLength !== undefined && { minLength: field.minLength }),
      ...(field.maxLength !== undefined && { maxLength: field.maxLength }),
    });
  }
  return { ...definition, outputs: { submit: port('Отправлено', object(Object.fromEntries(properties))) } };
}

function switchContract(node: NativeNode, definition: BlockDefinition, at: string): NodeContract {
  const cases = parse(switchCases, node.config.cases, at + '.config.cases');
  const ports = new Map<string, OutputPort>(Object.entries(definition.outputs));
  const values = new Set<unknown>();
  const kind = typeof cases[0]!.equals;
  for (const option of cases) {
    if (typeof option.equals !== kind || values.has(option.equals) || ports.has(option.port))
      throw new Error(at + '.config.cases: несовместимое или повторное значение или порт ' + option.port);
    values.add(option.equals);
    ports.set(option.port, port(option.port));
  }
  return {
    ...definition,
    input: object({ value: { type: kind === 'number' ? 'integer' : kind } }),
    outputs: Object.fromEntries(ports),
  };
}

function replyContract(node: NativeNode, definition: BlockDefinition, at: string): NodeContract {
  const config = parse(waitReplyConfig, node.config, at + '.config');
  const outputs = new Map(Object.entries(definition.outputs));
  if (!Object.keys(config.outcomes).length) throw new Error(at + '.config.outcomes: требуется хотя бы один исход');
  for (const [name, outcome] of Object.entries(config.outcomes)) {
    if (outputs.has(name)) throw new Error(at + '.config.outcomes.' + name + ': порт зарезервирован');
    outputs.set(name, port(outcome.title, checkObjectSchema(outcome.schema, at + '.config.outcomes.' + name + '.schema')));
  }
  return { ...definition, outputs: Object.fromEntries(outputs), events: [config.event] };
}

export function resolveBlockContract(node: NativeNode, definition: BlockDefinition, at: string): NodeContract {
  switch (node.type) {
    case 'ui.form':
      return formContract(node, definition, at);
    case 'flow.switch':
      return switchContract(node, definition, at);
    case 'flow.map':
    case 'flow.merge': {
      const schema = checkObjectSchema(node.config.schema, at + '.config.schema');
      const output = node.type === 'flow.map' ? 'mapped' : 'merged';
      return { ...definition, input: schema, outputs: { [output]: { ...definition.outputs[output]!, schema } } };
    }
    case 'data.snapshot': {
      parse(z.enum(['local', 'remote']), node.config.source, at + '.config.source');
      const schema = checkObjectSchema(node.config.itemSchema, at + '.config.itemSchema');
      return { ...definition, input: object({
        ...definition.input.properties, items: { type: 'array', items: schema },
      }, node.config.source === 'remote' ? ['items', 'expiresAt', 'searchId'] : ['items', 'expiresAt']) };
    }
    case 'wait.reply':
      return replyContract(node, definition, at);
    default:
      return definition;
  }
}

export function schemaFor(raw: ObjectSchema, at: string): Shape {
  return readShape(raw, {}, at);
}

export function acceptsShape(expected: Shape, actual: Shape): boolean {
  if (expected.type !== actual.type) return false;
  const target = expected.schema;
  const source = actual.schema;
  if (source?.type === 'string' && source.const !== undefined)
    return expected.check.safeParse(source.const).success;
  if (expected.format && expected.format !== actual.format) return false;

  if (target?.type === 'string' && source?.type === 'string') {
    return target.const === undefined &&
      (target.pattern === undefined || target.pattern === source.pattern) &&
      (target.minLength ?? 0) <= (source.minLength ?? 0) &&
      (target.maxLength ?? Infinity) >= (source.maxLength ?? Infinity);
  }
  if (target?.type === 'integer' && source?.type === 'integer') {
    return (target.minimum ?? -Infinity) <= (source.minimum ?? -Infinity) &&
      (target.maximum ?? Infinity) >= (source.maximum ?? Infinity);
  }
  if (target?.type === 'array' && source?.type === 'array') {
    return (target.maxItems ?? Infinity) >= (source.maxItems ?? Infinity) &&
      acceptsShape(expected.items!, actual.items!);
  }
  if (target?.type === 'object' && source?.type === 'object') {
    const closed = target.additionalProperties === false;
    if (closed && source.additionalProperties !== false) return false;
    for (const key of expected.required ?? []) if (!actual.required?.has(key)) return false;
    for (const [key, from] of actual.properties ?? []) {
      const to = expected.properties?.get(key);
      if (to ? !acceptsShape(to, from) : closed) return false;
    }
    return true;
  }
  return expected.type === 'boolean';
}
