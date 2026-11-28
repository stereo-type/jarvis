import { z } from 'zod';
import { id, map, parse, readShape } from './schema.ts';

export type ObjectSchema = {
  type: 'object';
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
};

export type OutputPort = { title: string; schema: ObjectSchema; required: boolean };
export type BlockEffect = 'none' | 'read' | 'write' | 'external';
export type RetryPolicy = 'never' | 'safe' | 'idempotent';
export type WaitKind = 'ui' | 'event' | 'timer';

export type BlockDefinition = {
  type: string;
  version: number;
  title: string;
  fields: Record<string, string>;
  configuration: ObjectSchema;
  input: ObjectSchema;
  outputs: Record<string, OutputPort>;
  effect: BlockEffect;
  retry: RetryPolicy;
  capabilities: string[];
  events: string[];
  errors: string[];
  wait?: WaitKind;
  entry?: boolean;
  terminal?: boolean;
  merge?: boolean;
};

export type WorkflowOperation = {
  provider: string;
  operation: string;
  version: number;
  title: string;
  input: ObjectSchema;
  outputs: Record<string, OutputPort>;
  connection: 'required' | 'optional' | 'none';
  effect: BlockEffect;
  retry: RetryPolicy;
  capabilities: string[];
  events?: string[];
  errors?: string[];
};

export const qualifiedName = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]*(\.[A-Za-z][A-Za-z0-9_-]*)*$/);
export const positiveVersion = z.number().int().positive().safe();
const label = z.string().trim().min(1);

const objectSchema = z.object({
  type: z.literal('object'),
  properties: map,
  required: z.array(z.string()).optional(),
  additionalProperties: z.boolean().optional(),
}).strict();

const effect = z.enum(['none', 'read', 'write', 'external']);
const retry = z.enum(['never', 'safe', 'idempotent']);
const outputPorts = z.record(id, z.object({
  title: label,
  schema: objectSchema,
  required: z.boolean(),
}).strict());

const definitionSchema = z.object({
  type: qualifiedName,
  version: positiveVersion,
  title: label,
  fields: z.record(id, label),
  configuration: objectSchema,
  input: objectSchema,
  outputs: outputPorts,
  effect,
  retry,
  capabilities: z.array(qualifiedName),
  events: z.array(qualifiedName),
  errors: z.array(qualifiedName),
  wait: z.enum(['ui', 'event', 'timer']).optional(),
  entry: z.boolean().optional(),
  terminal: z.boolean().optional(),
  merge: z.boolean().optional(),
}).strict();

const operationSchema = z.object({
  provider: qualifiedName,
  operation: qualifiedName,
  version: positiveVersion,
  title: label,
  input: objectSchema,
  outputs: outputPorts,
  connection: z.enum(['required', 'optional', 'none']),
  effect,
  retry,
  capabilities: z.array(qualifiedName),
  events: z.array(qualifiedName).optional(),
  errors: z.array(qualifiedName).optional(),
}).strict();

export function object(properties: Record<string, unknown> = {}, required = Object.keys(properties)): ObjectSchema {
  return { type: 'object', properties, required, additionalProperties: false };
}

function description(properties: Record<string, unknown>, required = Object.keys(properties)): ObjectSchema {
  return { ...object(properties, required), additionalProperties: true };
}

const string = { type: 'string' };
const nonEmpty = { type: 'string', minLength: 1 };
const positive = { type: 'integer', minimum: 1 };
const flag = { type: 'boolean' };
const dateTime = { type: 'string', format: 'date-time' };
const snapshotId = { type: 'string', format: 'uuid' };

export function port(title: string, schema = object()): OutputPort {
  return { title, schema, required: true };
}

function builtin(
  type: string,
  title: string,
  fields: Record<string, string>,
  configuration: ObjectSchema,
  input: ObjectSchema,
  outputs: Record<string, OutputPort>,
  options: Partial<Pick<BlockDefinition, 'effect' | 'retry' | 'entry' | 'terminal' | 'merge' | 'wait' | 'capabilities' | 'events' | 'errors'>> = {},
): BlockDefinition {
  return { type, version: 1, title, fields, configuration, input, outputs, effect: 'none', retry: 'never',
    capabilities: [], events: [], errors: [], ...options };
}

export const builtInBlocks: readonly BlockDefinition[] = [
  builtin('ui.form', 'Форма', { title: 'Заголовок', fields: 'Поля формы' },
    object({ title: nonEmpty, fields: { type: 'array', items: object({
      key: nonEmpty, label: nonEmpty, minLength: { type: 'integer', minimum: 0 }, maxLength: positive, trim: flag,
    }, ['key', 'label']) } }), object(), { submit: port('Отправлено', description({})) },
    { entry: true, wait: 'ui', events: ['submit'] }),
  builtin('flow.condition', 'Условие', {}, object(), object({ value: flag }), {
    yes: port('Да'), no: port('Нет'),
  }),
  builtin('flow.switch', 'Переключатель', { cases: 'Варианты' },
    object({ cases: { type: 'array', items: description({ port: nonEmpty }) } }),
    description({}), { default: port('Иначе') }),
  builtin('flow.map', 'Преобразование', { schema: 'Схема данных' },
    object({ schema: description({ type: string, properties: description({}) }) }),
    description({}), { mapped: port('Преобразовано', description({})) }),
  builtin('flow.merge', 'Слияние веток', { schema: 'Общая схема данных' },
    object({ schema: description({ type: string, properties: description({}) }) }),
    description({}), { merged: port('Объединено', description({})) }, { merge: true }),
  builtin('operation.call', 'Вызов операции', {
    provider: 'Провайдер', operation: 'Операция', operationVersion: 'Версия операции',
  }, object({ provider: nonEmpty, operation: nonEmpty, operationVersion: positive }), description({}), {},
  { effect: 'external' }),
  builtin('data.snapshot', 'Снимок выдачи', { source: 'Источник', itemSchema: 'Схема элемента' },
    object({ source: nonEmpty, itemSchema: description({ type: string, properties: description({}) }) }),
    description({ expiresAt: dateTime, searchId: string, peer: string }, ['expiresAt']),
    { saved: port('Сохранено', object({ snapshotId, expiresAt: dateTime })), error: port('Ошибка', object({ code: string })) },
    { effect: 'write', retry: 'idempotent', capabilities: ['snapshot.write'], errors: ['SNAPSHOT_FAILED'] }),
  builtin('ui.choice', 'Выбор', { title: 'Заголовок' },
    object({ title: nonEmpty }), object({ snapshotId, expiresAt: dateTime }), {
      select: port('Выбрано', object({ snapshotId, value: nonEmpty })),
      cancel: port('Отменено'), expired: port('Срок истёк'), error: port('Неверный выбор', object({ code: string })),
    }, { wait: 'ui', capabilities: ['snapshot.read'], events: ['select', 'cancel'], errors: ['INVALID_SELECTION'] }),
  builtin('wait.reply', 'Ожидание ответа', {
    event: 'Тип события', timeoutMs: 'Таймаут', lateReply: 'Поздний ответ', outcomes: 'Исходы ответа',
  }, object({ event: nonEmpty, timeoutMs: positive, lateReply: string, outcomes: description({}) }, ['event', 'timeoutMs', 'outcomes']),
  object({ correlationId: { type: 'string', format: 'uuid' } }), { timeout: port('Время ожидания истекло') }, { wait: 'event' }),
  builtin('wait.timer', 'Пауза', { timeoutMs: 'Длительность' },
    object({ timeoutMs: positive }), object(), { elapsed: port('Время истекло') }, { wait: 'timer' }),
  builtin('ui.result', 'Результат', { title: 'Заголовок', message: 'Сообщение' },
    object({ title: nonEmpty, message: string }, ['title']), object({ message: string, receipt: string }, []), {}, { terminal: true }),
];

function freeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

export function checkObjectSchema(raw: unknown, at: string): ObjectSchema {
  const schema = parse(objectSchema, raw, at);
  readShape(schema, {}, at);
  return schema as ObjectSchema;
}

function checkPorts(outputs: Record<string, OutputPort>, at: string): void {
  for (const [name, output] of Object.entries(outputs)) {
    readShape(output.schema, {}, at + '.outputs.' + name);
  }
}

export class WorkflowRegistry {
  readonly #blocks = new Map<string, BlockDefinition>();
  readonly #operations = new Map<string, WorkflowOperation>();

  constructor(blocks: readonly BlockDefinition[], operations: readonly WorkflowOperation[] = []) {
    for (const raw of blocks) {
      const at = raw.type + '@' + raw.version;
      const definition = parse(definitionSchema, structuredClone(raw), at) as BlockDefinition;
      if (this.#blocks.has(at)) throw new Error('Тип блока уже зарегистрирован: ' + at);
      readShape(definition.configuration, {}, at + '.config');
      readShape(definition.input, {}, at + '.input');
      checkPorts(definition.outputs, at);
      if (definition.terminal && Object.keys(definition.outputs).length)
        throw new Error(at + ': конечный блок не может иметь выходные порты');
      this.#blocks.set(at, freeze(definition));
    }
    for (const raw of operations) {
      const at = raw.provider + '/' + raw.operation + '@' + raw.version;
      const operation = parse(operationSchema, structuredClone(raw), at) as WorkflowOperation;
      if (this.#operations.has(at)) throw new Error('Операция уже зарегистрирована: ' + at);
      if (!Object.values(operation.outputs).some(output => output.required))
        throw new Error(at + ': у операции должен быть обязательный выход');
      readShape(operation.input, {}, at + '.input');
      checkPorts(operation.outputs, at);
      this.#operations.set(at, freeze(operation));
    }
  }

  block(type: string, version: number): BlockDefinition | undefined {
    return this.#blocks.get(type + '@' + version);
  }

  operation(provider: string, operation: string, version: number): WorkflowOperation | undefined {
    return this.#operations.get(provider + '/' + operation + '@' + version);
  }

  blocks(): readonly BlockDefinition[] { return [...this.#blocks.values()]; }

  operations(): readonly WorkflowOperation[] { return [...this.#operations.values()]; }

  withOperations(operations: readonly WorkflowOperation[]): WorkflowRegistry {
    return new WorkflowRegistry(this.blocks(), [...this.operations(), ...operations]);
  }
}

export const workflowRegistry = new WorkflowRegistry(builtInBlocks);
