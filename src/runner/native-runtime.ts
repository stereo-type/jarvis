import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { workflowRegistry, type WorkflowOperation } from '../config/workflow-registry.ts';
import {
  compileNativeWorkflow, snapshotNativeWorkflow, type CompiledNativeNode, type CompiledNativeWorkflow,
  type NativeOutput, type NativeStepContext,
} from '../config/workflow-v2.ts';
import {
  activeWait, finishAttempt, lockedRun, logAttempt, nativeRun, transaction,
  type CommandIntent, type NativeRun, type NativeTestSnapshot, type NativeWait,
} from './native-storage.ts';
import {
  advance, compileRun, failRun, openWait, outputData, processWait, readInput, type ReadSetting, type ResolveWaitTimeout,
} from './native-transitions.ts';

export type NativeOperationResult = { kind: 'output'; port: string; value: Record<string, unknown>; detail?: string }
  | { kind: 'retry' | 'uncertain'; code: string }
  | { kind: 'resume'; runId: string };

type ExpectedReply = { event: string; deadline: Date };

export type NativeOperationContext = NativeStepContext<Record<string, never>> & {
  expectedReply?: ExpectedReply;
  mode: 'live' | 'fixture';
};

export type NativeOperationRegistration = {
  operation: WorkflowOperation;
  resolveTimeout?: ResolveWaitTimeout;
  expect?: (
    node: CompiledNativeNode, input: Readonly<Record<string, unknown>>,
  ) => { event: string; timeoutMs: number } | undefined;
  execute(
    node: CompiledNativeNode, input: Readonly<Record<string, unknown>>, context: NativeOperationContext,
  ): NativeOperationResult | Promise<NativeOperationResult>;
};

export type NativeChoice = { value: string; label: string; details?: Record<string, unknown> };
export type NativeSelectionAdapter = {
  save(
    node: CompiledNativeNode, input: Readonly<Record<string, unknown>>, context: NativeOperationContext,
  ): NativeOperationResult | Promise<NativeOperationResult>;
  choices(
    scope: { snapshotId: string; actorId: string; runId: string }, db: Pick<PoolClient, 'query'>,
  ): Promise<readonly NativeChoice[]>;
};

export type NativeRuntimeOptions = {
  operations?: readonly NativeOperationRegistration[];
  selection?: NativeSelectionAdapter;
  readSetting?: ReadSetting;
};

export class NativeInvalidAction extends Error {}

const uuid = z.string().uuid();
const name = z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,127}$/);
const receipt = z.object({
  command: uuid, event: name, eventId: z.string().min(1).max(200), port: name, value: z.record(z.unknown()),
}).strict();
const expected = z.object({ event: name, timeoutMs: z.number().int().min(1).max(86_400_000) }).strict();
const maxDataSize = 256 * 1024;
const defaultDeadlineMs = 60_000;
const maxAttempts = 3;

function operationKey(operation: WorkflowOperation): string {
  return operation.provider + '/' + operation.operation + '@' + operation.version;
}

export class NativeRuntime {
  readonly registry;
  readonly #pool: Pool;
  readonly #options: NativeRuntimeOptions;
  readonly #operations: ReadonlyMap<string, NativeOperationRegistration>;

  constructor(pool: Pool, options: NativeRuntimeOptions = {}) {
    this.#pool = pool;
    this.#options = options;
    const registrations = options.operations ?? [];
    this.registry = workflowRegistry.withOperations(registrations.map(entry => entry.operation));
    this.#operations = new Map(registrations.map(entry => [operationKey(entry.operation), entry]));
  }

  async startTest(
    graph: unknown, actor: string, fixtures: Readonly<Record<string, NativeOutput>> = {},
    choices: Readonly<Record<string, readonly NativeChoice[]>> = {},
  ): Promise<string> {
    const compiled = compileNativeWorkflow(graph, this.registry);
    const fixtureOutputs = Object.fromEntries(Object.entries(fixtures).map(([nodeId, fixture]) => {
      const node = compiled.nodes.get(nodeId);
      if (!node || (!node.operation && node.node.type !== 'data.snapshot' && node.definition.wait !== 'event') || !node.transitions.has(fixture.port))
        throw new NativeInvalidAction('Неизвестный fixture для узла ' + nodeId);
      try {
        return [nodeId, outputData(node, fixture.port, fixture.value)];
      } catch {
        throw new NativeInvalidAction('Некорректный результат fixture для узла ' + nodeId);
      }
    }));
    const fixtureChoices = Object.fromEntries(Object.entries(choices).map(([nodeId, values]) => {
      if (compiled.nodes.get(nodeId)?.node.type !== 'ui.choice' ||
          new Set(values.map(choice => choice.value)).size !== values.length)
        throw new NativeInvalidAction('Некорректные варианты выбора для узла ' + nodeId);
      return [nodeId, values];
    }));
    const snapshot: NativeTestSnapshot = { ...snapshotNativeWorkflow(compiled), fixtureOutputs, fixtureChoices };
    if (Buffer.byteLength(JSON.stringify(snapshot)) > maxDataSize) throw new NativeInvalidAction('Снимок теста слишком велик');
    const id = randomUUID();
    await this.#pool.query(`INSERT INTO jarvis_runs
      (id,actor,workflow,step,status,command,native,test_snapshot,due)
      VALUES($1,$2,$3,$4,'waiting',$5,true,$6,'infinity')`,
    [id, actor, compiled.graph.id, compiled.entry, randomUUID(), snapshot]);
    return id;
  }

  async command(commandId: string) {
    if (!uuid.safeParse(commandId).success) return;
    const result = await this.#pool.query<CommandIntent & { actor: string; workflow: string; revision: number }>(
      `SELECT c.*,r.actor,r.workflow,r.revision FROM jarvis_native_commands c
        JOIN jarvis_runs r ON r.id=c.run WHERE c.command=$1 AND r.test_snapshot IS NULL`, [commandId]);
    const intent = result.rows[0];
    if (!intent) return;
    return {
      commandId: intent.command, runId: intent.run, actorId: intent.actor, workflowId: intent.workflow,
      revision: intent.revision, nodeId: intent.node, input: intent.input, deadline: intent.deadline,
      ...(intent.connection && { connectionId: intent.connection }),
      ...(intent.event && { expectedReply: { event: intent.event, deadline: intent.deadline } }),
    };
  }

  async receive(message: z.input<typeof receipt>): Promise<'accepted' | 'duplicate' | 'ignored'> {
    const input = receipt.safeParse(message);
    if (!input.success || Buffer.byteLength(JSON.stringify(input.data.value)) > maxDataSize) return 'ignored';
    return transaction(this.#pool, async db => {
      const { command, event, eventId, port, value } = input.data;
      const target = await db.query<{run: string; connection: string | null}>('SELECT run,connection FROM jarvis_native_commands WHERE command=$1 AND event=$2',
        [command, event]);
      const intent = target.rows[0];
      if (!intent) return 'ignored';
      const run = await lockedRun(db, intent.run);
      if (!run || run.test_snapshot) return 'ignored';
      const compiled = compileRun(run);
      const outputs = [...compiled.nodes.values()].filter(node => node.node.type === 'wait.reply' &&
        node.node.config.event === event && port !== 'timeout' && node.transitions.has(port));
      let verified: NativeOutput | undefined;
      for (const node of outputs) {
        try { verified = outputData(node, port, value); break; }
        catch { /* Один тип события может использоваться с разными схемами. */ }
      }
      if (!verified) return 'ignored';
      const result = await db.query(`INSERT INTO jarvis_native_inbox(command,event,event_id,port,value,connection) VALUES($1,$2,$3,$4,$5,$6)
        ON CONFLICT DO NOTHING`, [command, event, eventId, port, verified.value, intent.connection]);
      if (!result.rowCount) return 'duplicate';
      const waits = await db.query<NativeWait>(
        `SELECT * FROM jarvis_native_waits WHERE run=$1 AND source_command=$2 AND event=$3
          AND ((status='open' AND generation=$4) OR (status='timed_out' AND after_timeout=$4))`,
      [run.id, command, event, run.command]);
      const wait = waits.rows[0];
      if (wait) await this.#processWait(db, run, wait, compiled);
      return 'accepted';
    });
  }

  async view(id: string, actor: string) {
    const result = await this.#pool.query<NativeRun & { native_result: Record<string,unknown> | null }>(
      nativeRun + ' AND r.id=$1 AND r.actor=$2', [id, actor]);
    const run = result.rows[0];
    if (!run) throw new NativeInvalidAction('Запуск не найден');
    const node = compileRun(run).nodes.get(run.step)!;
    const base = {
      id: run.id, step: run.step, stepId: run.command, type: node.node.type, status: run.status, workflow: run.workflow,
      revision: run.revision, mode: run.test_snapshot ? 'test' as const : 'live' as const,
    };
    if (run.native_failure) {
      return { ...base, title: 'Шаг завершился ошибкой', failure: run.native_failure };
    }
    if (run.native_result) return { ...base, ...run.native_result };
    switch (node.node.type) {
      case 'ui.form': return { ...base, title: node.node.config.title, fields: node.node.config.fields };
      case 'ui.choice': return {
        ...base, title: node.node.config.title, expiresAt: run.expires,
        choices: run.status === 'waiting' ? await this.#choices(run, node) : [],
      };
      default: return { ...base, expiresAt: run.expires };
    }
  }

  async act(id: string, actor: string, step: string, event: string, data: Record<string, unknown>, stepId = data.stepId): Promise<boolean> {
    return transaction(this.#pool, async db => {
      const run = await lockedRun(db, id);
      if (!run || run.actor !== actor) throw new NativeInvalidAction('Запуск не найден');
      if (run.step !== step || (stepId !== undefined && stepId !== run.command)) return false;
      if (run.status === 'done' && event === 'cancel') {
        const result = await db.query(`UPDATE jarvis_native_waits SET status='cancelled'
          WHERE run=$1 AND after_timeout=$2 AND status='timed_out' AND late IS NOT NULL`, [id, run.command]);
        return result.rowCount === 1;
      }
      if (run.status !== 'waiting') return false;
      const compiled = compileRun(run);
      const node = compiled.nodes.get(step)!;
      const wait = await activeWait(db, run);
      if (wait?.deadline && wait.deadline.getTime() <= Date.now()) {
        await this.#processWait(db, run, wait, compiled);
        return false;
      }
      let output: NativeOutput | undefined;
      try {
        if (node.node.type === 'ui.form' && event === 'submit') {
          const fields = node.node.config.fields as { key: string; trim?: boolean }[];
          const values = Object.fromEntries(fields.map(field => {
            const value = Object.hasOwn(data, field.key) ? data[field.key] : undefined;
            return [field.key, field.trim && typeof value === 'string' ? value.trim() : value];
          }));
          output = outputData(node, 'submit', values);
        } else if (event === 'cancel' && node.transitions.has('cancel')) {
          output = outputData(node, 'cancel', {});
        } else if (node.node.type === 'ui.choice' && event === 'select') {
          const choices = await this.#choices(run, node, db);
          if (!choices.some(choice => choice.value === data.value)) throw new NativeInvalidAction('Недопустимое значение выбора');
          const input = readInput(run, node, this.#options.readSetting);
          output = outputData(node, 'select', { snapshotId: input.snapshotId, value: data.value });
        }
      } catch {
        throw new NativeInvalidAction('Недопустимые данные действия');
      }
      if (!output) throw new NativeInvalidAction('Недопустимое действие');
      if (wait) {
        const changed = await db.query(`UPDATE jarvis_native_waits SET status=$2 WHERE generation=$1
          AND (deadline IS NULL OR deadline>clock_timestamp())`, [wait.generation, event === 'cancel' ? 'cancelled' : 'answered']);
        if (!changed.rowCount) {
          await this.#processWait(db, run, wait, compiled);
          return false;
        }
      }
      await logAttempt(db, run, node.node.type, randomUUID(), output.port, 1, output.value);
      await advance(db, run, compiled, node, output, this.#options.readSetting);
      return true;
    });
  }

  async #choices(run: NativeRun, node: CompiledNativeNode, db: Pick<PoolClient, 'query'> = this.#pool): Promise<readonly NativeChoice[]> {
    if (run.expires && run.expires.getTime() <= Date.now()) return [];
    if (run.test_snapshot) {
      const choices = run.test_snapshot.fixtureChoices;
      return choices && Object.hasOwn(choices,node.node.nodeId) ? choices[node.node.nodeId]! : [];
    }
    if (!this.#options.selection) return [];
    const { snapshotId } = readInput(run, node, this.#options.readSetting);
    return this.#options.selection.choices({ snapshotId: snapshotId as string, actorId: run.actor, runId: run.id }, db);
  }

  async tick(workerSignal?: AbortSignal): Promise<boolean> {
    const work = await transaction(this.#pool, async db => {
      const result = await db.query<NativeRun>(nativeRun +
        " AND r.status IN ('ready','waiting') AND r.due<=clock_timestamp()" +
        ' ORDER BY r.due,r.id LIMIT 1 FOR UPDATE OF r SKIP LOCKED');
      const run = result.rows[0];
      if (!run) return;
      const compiled = compileRun(run);
      if (run.status === 'waiting') {
        const wait = await activeWait(db, run);
        if (!wait) throw new Error('Ожидание запуска отсутствует');
        await this.#processWait(db, run, wait, compiled);
        return { progressed: true as const };
      }
      const node = compiled.nodes.get(run.step)!;
      if (node.operation || node.node.type === 'data.snapshot') {
        return this.#claimOperation(db, run, compiled, node);
      }
      await this.#runBuiltin(db, run, compiled, node);
      return { progressed: true as const };
    });
    if (!work) return false;
    if ('intent' in work && work.intent) await this.#executeOperation(work.run, work.compiled, work.node, work.intent, work.request, workerSignal);
    return true;
  }

  #processWait(db: PoolClient, run: NativeRun, wait: NativeWait, compiled: CompiledNativeWorkflow) {
    return processWait(db, run, wait, compiled, this.#options.readSetting, async (client, commandId) => {
      const { rows } = await client.query<{ node: string }>(
        'SELECT node FROM jarvis_native_commands WHERE command=$1 AND run=$2', [commandId, run.id]);
      const source = rows[0] && compiled.nodes.get(rows[0].node)?.operation;
      return source && this.#operations.get(operationKey(source))?.resolveTimeout?.(client, commandId);
    });
  }

  async #runBuiltin(db: PoolClient, run: NativeRun, compiled: CompiledNativeWorkflow, node: CompiledNativeNode) {
    let input: Record<string, unknown>;
    try {
      input = readInput(run, node, this.#options.readSetting);
    } catch {
      await logAttempt(db, run, node.node.type, randomUUID(), 'INPUT_INVALID', 1);
      await failRun(db, run, 'INPUT_INVALID');
      return;
    }
    const config = node.node.config;
    const type = node.node.type;
    let output: NativeOutput | undefined;
    switch (type) {
      case 'flow.condition':
        output = outputData(node, input.value ? 'yes' : 'no', {});
        break;
      case 'flow.switch': {
        const cases = config.cases as { port: string; equals: unknown }[];
        output = outputData(node, cases.find(item => item.equals === input.value)?.port ?? 'default', {});
        break;
      }
      case 'flow.map':
      case 'flow.merge':
        output = outputData(node, type === 'flow.map' ? 'mapped' : 'merged', input);
        break;
      case 'ui.form':
        await openWait(db, run, 'ui', null);
        return;
      case 'ui.choice': {
        const wait = await openWait(db, run, 'ui', new Date(input.expiresAt as string));
        await this.#processWait(db, { ...run, status: 'waiting' }, wait, compiled);
        return;
      }
      case 'wait.timer':
        await openWait(db, run, 'timer', new Date(Date.now() + (config.timeoutMs as number)));
        return;
      case 'wait.reply': {
        if (run.test_snapshot) {
          const fixture = Object.hasOwn(run.test_snapshot.fixtureOutputs, run.step)
            ? run.test_snapshot.fixtureOutputs[run.step] : undefined;
          if (!fixture) {
            await logAttempt(db, run, type, randomUUID(), 'FIXTURE_REQUIRED', 1);
            await failRun(db, run, 'FIXTURE_REQUIRED');
            return;
          }
          output = fixture;
          break;
        }
        const correlation = uuid.safeParse(input.correlationId);
        const result = correlation.success ? await db.query<CommandIntent>(
          'SELECT * FROM jarvis_native_commands WHERE command=$1 AND run=$2 AND event=$3',
          [correlation.data, run.id, config.event]) : undefined;
        const intent = result?.rows[0];
        if (!intent) {
          await logAttempt(db, run, type, randomUUID(), 'WAIT_COMMAND_UNKNOWN', 1);
          await failRun(db, run, 'WAIT_COMMAND_UNKNOWN');
          return;
        }
        const deadline = new Date(Math.min(intent.deadline.getTime(), Date.now() + (config.timeoutMs as number)));
        const late = (config.lateReply ?? null) as 'resume' | 'reconcile' | null;
        const wait = await openWait(db, run, 'event', deadline, intent.command, intent.event, late);
        await this.#processWait(db, { ...run, status: 'waiting' }, wait, compiled);
        return;
      }
      default:
        await logAttempt(db, run, type, randomUUID(), 'BLOCK_HANDLER_UNKNOWN', 1);
        await failRun(db, run, 'BLOCK_HANDLER_UNKNOWN');
        return;
    }
    await logAttempt(db, run, type, randomUUID(), output.port, 1, input);
    await advance(db, run, compiled, node, output, this.#options.readSetting);
  }

  async #claimOperation(db: PoolClient, run: NativeRun, compiled: CompiledNativeWorkflow, node: CompiledNativeNode) {
    const operation = node.operation ? operationKey(node.operation) : node.node.type;
    const request = randomUUID();
    const registration = this.#operations.get(operation);
    const claimed = { ...run, lease: randomUUID(), attempts: run.attempts + 1 };
    const fail = async (code: string) => {
      await logAttempt(db, claimed, operation, request, code);
      await this.#failureTransition(db, claimed, compiled, node, code);
      return { progressed: true as const };
    };
    if (run.test_snapshot) {
      const fixture = Object.hasOwn(run.test_snapshot.fixtureOutputs, run.step)
        ? run.test_snapshot.fixtureOutputs[run.step] : undefined;
      if (!fixture) return fail('FIXTURE_REQUIRED');
      let input: Record<string, unknown> | undefined;
      try { input = readInput(run, node, this.#options.readSetting); }
      catch { /* A fixture can represent an operation without configuring its real environment. */ }
      await logAttempt(db, claimed, operation, request, fixture.port, claimed.attempts, input);
      await advance(db, run, compiled, node, fixture, this.#options.readSetting);
      return { progressed: true as const };
    }
    if (node.operation ? !registration : !this.#options.selection) return fail('ADAPTER_UNAVAILABLE');

    const saved = await db.query<CommandIntent>('SELECT * FROM jarvis_native_commands WHERE command=$1', [run.command]);
    let intent = saved.rows[0];
    if (intent) {
      if (!this.#canReplay(node) || (intent.event !== null && intent.deadline.getTime() <= Date.now()))
        return fail('EFFECT_UNCERTAIN');
    } else {
      let input: Record<string, unknown>;
      let expectation: z.output<typeof expected> | undefined;
      try {
        input = readInput(run, node, this.#options.readSetting);
        if (Buffer.byteLength(JSON.stringify(input)) > maxDataSize) return fail('INPUT_TOO_LARGE');
        const reply = registration?.expect?.(node, input);
        if (reply) expectation = expected.parse(reply);
      } catch {
        return fail('INPUT_OR_EXPECTATION_INVALID');
      }
      const deadline = new Date(Date.now() + (expectation?.timeoutMs ?? defaultDeadlineMs));
      const result = await db.query<CommandIntent>(`INSERT INTO jarvis_native_commands(command,run,node,connection,input,deadline,event,effect,retry)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [run.command, run.id, run.step, node.node.connectionId ?? null, input, deadline, expectation?.event ?? null,
        node.contract.effect, node.contract.retry]);
      intent = result.rows[0]!;
    }
    if (claimed.attempts > maxAttempts) return fail('ATTEMPTS_EXHAUSTED');
    if (run.lease) {
      await db.query("UPDATE jarvis_attempts SET finished=clock_timestamp(),outcome='LEASE_EXPIRED' WHERE command=$1 AND finished IS NULL",
        [run.command]);
    }
    await db.query(`UPDATE jarvis_runs SET lease=$2,attempts=$3,due=clock_timestamp()+interval '75 seconds'
      WHERE id=$1`, [run.id, claimed.lease, claimed.attempts]);
    await logAttempt(db, claimed, operation, request, null);
    return { run: claimed, compiled, node, intent, request };
  }

  #canReplay(node: CompiledNativeNode): boolean {
    const { effect, retry } = node.contract;
    if (retry === 'idempotent') return true;
    return (effect === 'read' || effect === 'none') && retry === 'safe';
  }

  async #executeOperation(
    run: NativeRun, compiled: CompiledNativeWorkflow, node: CompiledNativeNode, intent: CommandIntent,
    requestId: string, workerSignal?: AbortSignal,
  ) {
    if (workerSignal?.aborted) return;
    const registration = node.operation ? this.#operations.get(operationKey(node.operation)) : undefined;
    const deadline = intent.event ? intent.deadline : new Date(Date.now() + defaultDeadlineMs);
    const timeout = AbortSignal.timeout(Math.max(1, Math.min(defaultDeadlineMs, deadline.getTime() - Date.now())));
    const context: NativeOperationContext = {
      runId: run.id, actorId: run.actor, workflowId: run.workflow, revision: run.revision!,
      nodeId: run.step, commandId: run.command, requestId, deadline,
      signal: workerSignal ? AbortSignal.any([workerSignal, timeout]) : timeout,
      adapters: {}, mode: 'live',
      ...(intent.event && { expectedReply: { event: intent.event, deadline: intent.deadline } }),
    };
    let result: NativeOperationResult;
    try {
      result = registration
        ? await registration.execute(node, intent.input, context)
        : await this.#options.selection!.save(node, intent.input, context);
    } catch {
      result = { kind: this.#canReplay(node) ? 'retry' : 'uncertain', code: 'OPERATION_FAILED' };
    }
    if (workerSignal?.aborted) return;
    await transaction(this.#pool, async db => {
      const current = await lockedRun(db, run.id);
      if (!current || current.lease !== run.lease || current.command !== run.command) {
        await finishAttempt(db, requestId, 'LEASE_LOST');
        return;
      }
      if (result.kind === 'output') {
        let output: NativeOutput | undefined;
        try {
          const data = outputData(node, result.port, result.value);
          if (node.transitions.has(data.port) && Buffer.byteLength(JSON.stringify(data.value)) <= maxDataSize) output = data;
        } catch {
          // Контракт адаптера задаёт допустимую форму результата и переход.
        }
        if (!output) {
          await finishAttempt(db, requestId, 'OUTPUT_INVALID');
          await this.#failureTransition(db, current, compiled, node, 'OUTPUT_INVALID');
          return;
        }
        await db.query('UPDATE jarvis_native_commands SET delivered_at=clock_timestamp() WHERE command=$1', [run.command]);
        await finishAttempt(db, requestId, output.port, result.detail?.slice(0, 1000));
        await advance(db, current, compiled, node, output, this.#options.readSetting);
        return;
      }
      if (result.kind === 'resume') {
        if (await this.#resume(db, current, result.runId)) {
          await finishAttempt(db, requestId, 'RESUMED_EXISTING_RUN');
        } else {
          await finishAttempt(db, requestId, 'RESUME_TARGET_INVALID');
          await this.#failureTransition(db, current, compiled, node, 'RESUME_TARGET_INVALID');
        }
        return;
      }
      if (result.kind === 'retry' && this.#canReplay(node) && current.attempts < maxAttempts) {
        await finishAttempt(db, requestId, 'RETRY_PLANNED');
        await db.query(`UPDATE jarvis_runs SET lease=NULL,due=clock_timestamp()+($2::int * interval '1 second')
          WHERE id=$1`, [run.id, current.attempts]);
        return;
      }
      const fallback = node.contract.effect === 'external' || node.contract.effect === 'write' ? 'EFFECT_UNCERTAIN' : 'OPERATION_FAILED';
      const code = node.contract.errors.includes(result.code) ? result.code : fallback;
      await finishAttempt(db, requestId, code);
      await this.#failureTransition(db, current, compiled, node, code, fallback === 'EFFECT_UNCERTAIN');
    });
  }

  async #resume(db: PoolClient, run: NativeRun, target: string): Promise<boolean> {
    if (target === run.id || !uuid.safeParse(target).success) return false;
    const result = await db.query(`UPDATE jarvis_runs AS source SET status='done',resumed_run=$2,lease=NULL,expires=NULL
      FROM jarvis_runs AS target WHERE source.id=$1 AND target.id=$2 AND target.native AND target.test_snapshot IS NULL
      AND target.actor=source.actor AND target.workflow=source.workflow AND target.revision=source.revision
      AND target.resumed_run IS NULL`, [run.id, target]);
    return result.rowCount === 1;
  }

  async #failureTransition(
    db: PoolClient, run: NativeRun, compiled: CompiledNativeWorkflow, node: CompiledNativeNode, code: string,
    uncertain = code === 'EFFECT_UNCERTAIN',
  ): Promise<void> {
    const port = uncertain && node.transitions.has('uncertain') ? 'uncertain' : 'error';
    if (node.transitions.has(port)) {
      const acceptsCode = node.outputs.get(port)?.properties?.has('code');
      let output: NativeOutput | undefined;
      try { output = outputData(node, port, acceptsCode ? { code } : {}); }
      catch { /* Для ошибки без совместимого порта сохраняется статус запуска. */ }
      if (output) {
        await advance(db, run, compiled, node, output, this.#options.readSetting);
        return;
      }
    }
    await failRun(db, run, code);
  }
}
