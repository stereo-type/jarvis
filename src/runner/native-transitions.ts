import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { Shape } from '../config/schema.ts';
import { WorkflowRegistry } from '../config/workflow-registry.ts';
import {
  compileNativeWorkflow, resolveNativeInput, validateNativeOutput, type CompiledNativeNode,
  type CompiledNativeWorkflow, type NativeOutput,
} from '../config/workflow-v2.ts';
import { logAttempt, type InboxMessage, type NativeRun, type NativeWait } from './native-storage.ts';

const maximumRunData = 1_048_576;

export type ReadSetting = (name: string, shape: Shape) => unknown;
export type WaitTimeoutFailure = { code: string; title: string; message: string };
export type ResolveWaitTimeout = (db: PoolClient, commandId: string) => Promise<WaitTimeoutFailure | undefined>;

export function compileRun(run: NativeRun): CompiledNativeWorkflow {
  const { graph, blocks, operations } = run.snapshot;
  return compileNativeWorkflow(graph, new WorkflowRegistry(blocks, operations), 'Снимок запуска');
}

export function readInput(run: NativeRun, node: CompiledNativeNode, readSetting?: ReadSetting) {
  const incoming = run.native_incoming && node.incoming.find(edge =>
    edge.from.nodeId === run.native_incoming!.nodeId && edge.from.port === run.native_incoming!.port);
  return resolveNativeInput(node, new Map(Object.entries(run.outputs)), incoming || undefined, readSetting);
}

function declared(shape: Shape, value: unknown): unknown {
  if (shape.type === 'array' && Array.isArray(value)) return value.map(item => declared(shape.items!, item));
  if (shape.type !== 'object' || !value || typeof value !== 'object') return value;
  return Object.fromEntries([...shape.properties ?? []]
    .filter(([key]) => Object.hasOwn(value, key))
    .map(([key, field]) => [key, declared(field, (value as Record<string, unknown>)[key])]));
}

export function outputData(node: CompiledNativeNode, port: string, raw: unknown): NativeOutput {
  const validated = validateNativeOutput(node, port, raw);
  return { port, value: declared(node.outputs.get(port)!, validated.value) as Record<string, unknown> };
}

export async function openWait(
  db: PoolClient, run: NativeRun, kind: NativeWait['kind'], deadline: Date | null,
  source: string | null = null, event: string | null = null, late: NativeWait['late'] = null,
) {
  const result = await db.query<NativeWait>(`INSERT INTO jarvis_native_waits(generation,run,node,kind,deadline,source_command,event,late,status)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,'open') RETURNING *`,
  [run.command, run.id, run.step, kind, deadline, source, event, late]);
  await db.query(`UPDATE jarvis_runs SET status='waiting', expires=$2::timestamptz, due=coalesce($2::timestamptz,'infinity'::timestamptz), lease=NULL WHERE id=$1`,
    [run.id, deadline]);
  return result.rows[0]!;
}

export async function failRun(db: PoolClient, run: NativeRun, code: string): Promise<void> {
  await db.query(`UPDATE jarvis_runs SET status='done',native_failure=$2,lease=NULL,expires=NULL WHERE id=$1`,
    [run.id, code]);
}

export async function advance(
  db: PoolClient, run: NativeRun, compiled: CompiledNativeWorkflow, node: CompiledNativeNode, output: NativeOutput,
  readSetting?: ReadSetting, resultOverride?: { title: string; message: string; failure: string },
): Promise<NativeRun> {
  const edge = node.transitions.get(output.port);
  if (!edge) throw new Error('Выход блока не связан');
  const destination = compiled.nodes.get(edge.to.nodeId)!;
  const outputs = { ...run.outputs, [node.node.nodeId]: output };
  if (Buffer.byteLength(JSON.stringify(outputs)) > maximumRunData) {
    await failRun(db, run, 'RUN_DATA_LIMIT');
    return { ...run, status: 'done', native_failure: 'RUN_DATA_LIMIT' };
  }
  const command = randomUUID();
  const next: NativeRun = {
    ...run, step: destination.node.nodeId, status: destination.definition.terminal ? 'done' : 'ready',
    command, outputs, attempts: 0, lease: null, expires: null, native_failure: null,
    native_incoming: edge.from,
  };
  let display: Record<string, unknown> | null = null;
  if (destination.definition.terminal) {
    try {
      const input = readInput(next, destination, readSetting);
      display = { title: destination.node.config.title, message: destination.node.config.message, ...input, ...resultOverride };
    } catch {
      await failRun(db, run, 'RESULT_INPUT_INVALID');
      return { ...run, status: 'done', native_failure: 'RESULT_INPUT_INVALID' };
    }
  }
  await db.query(`UPDATE jarvis_runs SET step=$2,status=$3,outputs=$4,command=$5,
    attempts=0,lease=NULL,expires=NULL,due=clock_timestamp(),native_incoming=$6,native_failure=NULL,native_result=$7 WHERE id=$1`,
  [run.id, next.step, next.status, outputs, command, next.native_incoming, display]);
  if (destination.node.type === 'ui.form') {
    await openWait(db, next, 'ui', null);
    next.status = 'waiting';
  }
  return next;
}

async function pendingMessages(db: PoolClient, wait: NativeWait) {
  const result = await db.query<InboxMessage>(`SELECT command,event,event_id,port,value,received_at
    FROM jarvis_native_inbox WHERE command=$1 AND event=$2 AND processed_at IS NULL
    ORDER BY received_at,event_id`, [wait.source_command, wait.event]);
  return result.rows;
}

async function consumed(db: PoolClient, message: InboxMessage) {
  await db.query(`UPDATE jarvis_native_inbox SET processed_at=clock_timestamp()
    WHERE command=$1 AND event=$2 AND event_id=$3`, [message.command, message.event, message.event_id]);
}

function eligibleMessage(
  compiled: CompiledNativeWorkflow, node: CompiledNativeNode, wait: NativeWait, message: InboxMessage, now: Date,
): NativeOutput | undefined {
  if (message.port === 'timeout' || !node.transitions.has(message.port)) return;
  if (wait.status === 'timed_out' && wait.late === 'reconcile') {
    const destination = compiled.nodes.get(node.transitions.get(message.port)!.to.nodeId)!;
    if (!destination.definition.terminal || destination.contract.effect !== 'none' || destination.definition.wait) return;
  }
  try {
    const output = outputData(node, message.port, message.value);
    const expiresAt = output.value.expiresAt;
    if (typeof expiresAt === 'string' && Date.parse(expiresAt) <= now.getTime()) return;
    return output;
  } catch {
    return;
  }
}

export async function processWait(
  db: PoolClient, run: NativeRun, wait: NativeWait, compiled: CompiledNativeWorkflow, readSetting?: ReadSetting,
  resolveTimeout?: ResolveWaitTimeout,
): Promise<boolean> {
  const node = compiled.nodes.get(wait.node)!;
  const now = (await db.query<{now: Date}>('SELECT clock_timestamp() AS now')).rows[0]!.now;
  const opened = wait.status === 'open' && run.command === wait.generation && run.status === 'waiting';
  const late = wait.status === 'timed_out' && wait.late !== null && run.command === wait.after_timeout && run.status === 'done';
  if (!opened && !late) return false;

  if (wait.kind === 'event') {
    for (const message of await pendingMessages(db, wait)) {
      if (!late && wait.deadline && message.received_at > wait.deadline) break;
      const output = eligibleMessage(compiled, node, wait, message, now);
      await consumed(db, message);
      if (!output) continue;
      const step = { ...run, step: wait.node, command: wait.generation };
      await logAttempt(db, step, node.node.type, randomUUID(), late ? 'late:' + output.port : output.port, 1);
      await db.query("UPDATE jarvis_native_waits SET status='answered' WHERE generation=$1", [wait.generation]);
      await advance(db, step, compiled, node, output, readSetting);
      return true;
    }
  }
  if (!opened || !wait.deadline || wait.deadline > now) return false;

  const port = wait.kind === 'ui' ? 'expired' : wait.kind === 'timer' ? 'elapsed' : 'timeout';
  const output = outputData(node, port, {});
  const failure = wait.kind === 'event' && wait.source_command
    ? await resolveTimeout?.(db, wait.source_command)
    : undefined;
  await logAttempt(db, run, node.node.type, randomUUID(), failure?.code ?? port, 1);
  const resultOverride = failure && { title: failure.title, message: failure.message, failure: failure.code };
  const next = await advance(db, run, compiled, node, output, readSetting, resultOverride);
  await db.query("UPDATE jarvis_native_waits SET status=$2,after_timeout=$3 WHERE generation=$1",
    [wait.generation, wait.kind === 'event' ? 'timed_out' : 'answered', failure ? null : next.command]);
  if (!failure && wait.kind === 'event' && wait.late && next.status === 'done' && !next.native_failure) {
    await processWait(db, next, { ...wait, status: 'timed_out', after_timeout: next.command }, compiled, readSetting);
  }
  return true;
}
