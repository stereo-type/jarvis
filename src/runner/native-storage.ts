import type { Pool, PoolClient } from 'pg';
import type { NativeOutput, NativeWorkflowSnapshot } from '../config/workflow-v2.ts';

export async function migrateNative(client: PoolClient): Promise<void> {
  await client.query(`
    ALTER TABLE jarvis_runs ALTER COLUMN revision DROP NOT NULL;
    ALTER TABLE jarvis_runs ADD COLUMN IF NOT EXISTS native boolean NOT NULL DEFAULT false;
    ALTER TABLE jarvis_runs ADD COLUMN IF NOT EXISTS test_snapshot jsonb;
    ALTER TABLE jarvis_runs ADD COLUMN IF NOT EXISTS native_incoming jsonb;
    ALTER TABLE jarvis_runs ADD COLUMN IF NOT EXISTS native_failure text;
    ALTER TABLE jarvis_runs ADD COLUMN IF NOT EXISTS native_result jsonb;
    ALTER TABLE jarvis_attempts ADD COLUMN IF NOT EXISTS native_input jsonb;
    CREATE INDEX IF NOT EXISTS jarvis_native_due ON jarvis_runs(due) WHERE native AND status <> 'done';

    CREATE TABLE IF NOT EXISTS jarvis_native_commands (
      command uuid PRIMARY KEY, run uuid NOT NULL REFERENCES jarvis_runs(id) ON DELETE CASCADE,
      node text NOT NULL, connection text, input jsonb NOT NULL, deadline timestamptz NOT NULL,
      event text, effect text NOT NULL CHECK (effect IN ('none','read','write','external')),
      retry text NOT NULL CHECK (retry IN ('never','safe','idempotent')), delivered_at timestamptz
    );
    CREATE TABLE IF NOT EXISTS jarvis_native_waits (
      generation uuid PRIMARY KEY, run uuid NOT NULL REFERENCES jarvis_runs(id) ON DELETE CASCADE,
      node text NOT NULL, kind text NOT NULL CHECK(kind IN ('ui','event','timer')),
      source_command uuid REFERENCES jarvis_native_commands(command), event text, deadline timestamptz,
      late text CHECK(late IN ('resume','reconcile')),
      status text NOT NULL CHECK(status IN ('open','timed_out','answered','cancelled')),
      after_timeout uuid
    );
    CREATE INDEX IF NOT EXISTS jarvis_native_wait_event ON jarvis_native_waits(source_command,event);
    CREATE TABLE IF NOT EXISTS jarvis_native_inbox (
      command uuid NOT NULL REFERENCES jarvis_native_commands(command) ON DELETE CASCADE,
      connection text, event text NOT NULL, event_id text NOT NULL, port text NOT NULL, value jsonb NOT NULL,
      received_at timestamptz NOT NULL DEFAULT clock_timestamp(), processed_at timestamptz,
      PRIMARY KEY(command,event,event_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS jarvis_native_event_dedupe ON jarvis_native_inbox(connection,event_id)
      WHERE connection IS NOT NULL;
    CREATE INDEX IF NOT EXISTS jarvis_native_pending_event ON jarvis_native_inbox(command,event,received_at)
      WHERE processed_at IS NULL;
  `);
}

type FixtureChoice = { value: string; label: string; details?: Record<string, unknown> };
export type NativeTestSnapshot = NativeWorkflowSnapshot & {
  fixtureOutputs: Record<string, NativeOutput>;
  fixtureChoices?: Record<string, readonly FixtureChoice[]>;
};

export type NativeRun = {
  id: string;
  actor: string;
  workflow: string;
  revision: number | null;
  step: string;
  status: 'ready' | 'waiting' | 'done';
  command: string;
  lease: string | null;
  attempts: number;
  outputs: Record<string, NativeOutput>;
  expires: Date | null;
  native_incoming: { nodeId: string; port: string } | null;
  native_failure: string | null;
  test_snapshot: NativeTestSnapshot | null;
  snapshot: NativeWorkflowSnapshot;
};

export type CommandIntent = {
  command: string;
  run: string;
  node: string;
  connection: string | null;
  input: Record<string, unknown>;
  deadline: Date;
  event: string | null;
  delivered_at: Date | null;
};

export type NativeWait = {
  generation: string;
  run: string;
  node: string;
  kind: 'ui' | 'event' | 'timer';
  source_command: string | null;
  event: string | null;
  deadline: Date | null;
  late: 'resume' | 'reconcile' | null;
  status: 'open' | 'timed_out' | 'answered' | 'cancelled';
  after_timeout: string | null;
};

export type InboxMessage = {
  command: string;
  event: string;
  event_id: string;
  port: string;
  value: unknown;
  received_at: Date;
};

export const nativeRun = "SELECT r.*, coalesce(r.test_snapshot,d.snapshot) AS snapshot FROM jarvis_runs r " +
  "LEFT JOIN jarvis_definitions d USING(workflow,revision) WHERE r.native";

export async function transaction<T>(pool: Pool, task: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await task(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function lockedRun(client: PoolClient, id: string): Promise<NativeRun | undefined> {
  return (await client.query<NativeRun>(nativeRun + ' AND r.id=$1 FOR UPDATE OF r', [id])).rows[0];
}

export async function activeWait(client: PoolClient, run: NativeRun): Promise<NativeWait | undefined> {
  return (await client.query<NativeWait>("SELECT * FROM jarvis_native_waits WHERE run=$1 AND generation=$2 AND status='open'",
    [run.id, run.command])).rows[0];
}

export async function logAttempt(
  client: PoolClient, run: NativeRun, operation: string, request: string, outcome: string | null, attempt = run.attempts,
  input?: Record<string, unknown>,
): Promise<void> {
  await client.query("INSERT INTO jarvis_attempts(request,run,step,operation,attempt,command,finished,outcome,native_input) " +
    "VALUES($1,$2,$3,$4,$5,$6,CASE WHEN $7::text IS NULL THEN NULL ELSE clock_timestamp() END,$7,$8::jsonb)",
    [request, run.id, run.step, operation, attempt, run.command, outcome, run.test_snapshot ? input ?? null : null]);
}

export async function finishAttempt(client: PoolClient, request: string, outcome: string, detail?: string): Promise<void> {
  await client.query('UPDATE jarvis_attempts SET finished=clock_timestamp(),outcome=$2,detail=$3 WHERE request=$1',
    [request, outcome, detail ?? null]);
}
