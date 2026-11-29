import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { isDeepStrictEqual } from 'node:util';
import { normalizeStoredConnection, readCatalogFiles } from '../config/catalog.ts';
import { readJson } from '../config/schema.ts';
import type { WorkflowNode } from '../config/workflow.ts';
import { compileLegacySnapshot, type LegacySnapshot } from '../config/legacy-snapshot.ts';
import { ConnectionResolver } from '../config/connections.ts';
import { callService } from './service-call.ts';
import { CinemaBridge } from '../cinema/bridge.ts';
import { cinemaWorkflowId } from '../cinema/install.ts';
import { cinemaDisabledMessage } from '../cinema/webhook.ts';
import { nativeCinemaOptions } from '../cinema/native-options.ts';
import { NativeCinemaTelegram } from '../cinema/native-telegram.ts';
import { NativeCinemaLocal } from '../cinema/native-local.ts';
import type { CinemaProbe } from '../cinema/probe.ts';
import { NativeInvalidAction, NativeRuntime } from './native-runtime.ts';

type Snapshot = LegacySnapshot;
type Run = {
  id: string; actor: string; workflow: string; revision: number; step: string;
  status: 'ready' | 'waiting' | 'done'; command: string; lease: string | null; attempts: number; uncertain: boolean;
  outputs: Record<string, unknown>; expires: Date | null; snapshot: Snapshot; resumed_run:string|null; request_id:string|null; test_snapshot?:unknown;
  native: boolean; remote?:boolean; accepted?:boolean; queued?:boolean; deadline?:Date;
};
function compile(snapshot: Snapshot) {
  return compileLegacySnapshot(snapshot, 'опубликованный граф');
}
type Definition = ReturnType<typeof compile>;

export class RunNotFound extends Error {}
export class WorkflowNotPublished extends Error {}
export class CinemaDisabled extends Error {}
export class InvalidAction extends Error {}

function resolveValue(value: unknown, outputs: Record<string, unknown>): unknown {
  if (typeof value !== 'object' || !value || !('$ref' in value) || typeof value.$ref !== 'string') return value;
  let current: unknown = outputs;
  for (const segment of value.$ref.split('.')) {
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, segment)) throw new Error('Недоступное поле ' + value.$ref);
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function items(node: Extract<WorkflowNode, {type:'ui.choice'}>, run: Run) {
  return resolveValue(node.items, run.outputs) as Record<string, unknown>[];
}

const joinedRun = `SELECT r.*, coalesce(r.test_snapshot,d.snapshot) AS snapshot, c.command IS NOT NULL AS remote, c.accepted_at IS NOT NULL AS accepted,
  c.tries=0 AS queued,c.deadline
  FROM jarvis_runs r LEFT JOIN jarvis_definitions d USING(workflow,revision)
  LEFT JOIN jarvis_filmobot_commands c ON c.command=r.command`;

export class Runner {
  private pool: Pool;
  private env: NodeJS.ProcessEnv;
  private readonly connections: ConnectionResolver;
  readonly cinema: CinemaBridge;
  readonly native: NativeRuntime;
  readonly telegram: NativeCinemaTelegram | undefined;

  constructor(pool: Pool, env = process.env, cinema = new CinemaBridge(pool,env), native?: NativeRuntime, telegram?: NativeCinemaTelegram) {
    this.pool = pool;
    this.env = env;
    this.connections = new ConnectionResolver(env);
    this.cinema = cinema;
    if (native) {
      this.native = native;
      this.telegram = telegram;
    } else {
      const local = new NativeCinemaLocal(pool,env);
      this.telegram = telegram ?? new NativeCinemaTelegram(pool,local,env);
      const options = nativeCinemaOptions(pool,env,local);
      this.native = new NativeRuntime(pool,{...options,operations:[...(options.operations ?? []),...this.telegram.registrations()]});
    }
  }

  async publish(connection: string, workflow: string) {
    const snapshot = { ...await readCatalogFiles(connection), graph: await readJson(workflow) };
    const { graph } = compile(snapshot);
    const saved = await this.pool.query(`WITH saved AS (
      INSERT INTO jarvis_definitions(workflow,revision,snapshot) VALUES($1,$2,$3)
      ON CONFLICT(workflow,revision) DO UPDATE SET snapshot=excluded.snapshot
      WHERE jarvis_definitions.snapshot=excluded.snapshot RETURNING workflow,revision
    ), registered AS (
      INSERT INTO jarvis_workflows(workflow,published_revision)
      SELECT workflow, CASE WHEN workflow='cinema.search-and-download' THEN revision END FROM saved
      ON CONFLICT DO NOTHING
    ) SELECT revision FROM saved`, [graph.id, graph.revision, snapshot]);
    if (!saved.rowCount) {
      const {rows} = await this.pool.query<{snapshot: Snapshot}>(
        'SELECT snapshot FROM jarvis_definitions WHERE workflow=$1 AND revision=$2',[graph.id,graph.revision]);
      const previous=rows[0]?.snapshot;
      const normalized=previous && {...previous,config:normalizeStoredConnection(previous.config)};
      if (!isDeepStrictEqual(normalized,snapshot)) throw new Error('Ревизия уже опубликована с другим содержимым');
    }
    return { workflow: graph.id, revision: graph.revision };
  }

  private assertStartEnabled(workflow: string) {
    if (workflow === cinemaWorkflowId && this.env.APP_CINEMA_ENABLED === 'false')
      throw new CinemaDisabled(cinemaDisabledMessage);
  }

  async start(workflow: string, actor: string) {
    if (!/^[1-9][0-9]*$/.test(actor)) throw new Error('Требуется числовой Telegram ID');
    this.assertStartEnabled(workflow);
    const id = randomUUID();
    const result = await this.pool.query(`INSERT INTO jarvis_runs(id,actor,workflow,revision,step,status,command)
      SELECT $1,$2,workflow,revision,snapshot->'graph'->>'entry','waiting',$3 FROM jarvis_definitions
      WHERE workflow=$4 AND snapshot->'graph'->>'schemaVersion'='jarvis.workflow/v1' ORDER BY revision DESC LIMIT 1`, [id, actor, randomUUID(), workflow]);
    if (!result.rowCount) throw new Error('Workflow не опубликован');
    return id;
  }

  async startPublished(workflow: string, actor: string, requestId: string | null = null) {
    this.assertStartEnabled(workflow);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const publication = await client.query<{published_revision: number | null}>(`SELECT published_revision
        FROM jarvis_workflows WHERE workflow=$1 FOR SHARE`, [workflow]);
      const existing = async () => (await client.query<{id: string}>(`SELECT id FROM jarvis_runs
        WHERE workflow=$1 AND actor=$2 AND request_id=$3`, [workflow, actor, requestId])).rows[0]?.id;
      let id = requestId === null ? undefined : await existing();
      if (!id) {
        const revision = publication.rows[0]?.published_revision;
        if (revision == null) throw new WorkflowNotPublished('Workflow не опубликован.');
        const inserted = await client.query<{id: string}>(`INSERT INTO jarvis_runs(id,actor,workflow,revision,step,status,command,request_id,native,due)
          SELECT $1,$2,workflow,revision,snapshot->'graph'->>'entry','waiting',$3,$4,
          snapshot->'graph'->>'schemaVersion'='jarvis.workflow/v2',
          CASE WHEN snapshot->'graph'->>'schemaVersion'='jarvis.workflow/v2' THEN 'infinity'::timestamptz ELSE now() END
          FROM jarvis_definitions WHERE workflow=$5 AND revision=$6
          AND snapshot->'graph'->>'schemaVersion' IN ('jarvis.workflow/v1','jarvis.workflow/v2')
          ON CONFLICT(actor,workflow,request_id) DO NOTHING RETURNING id`,
          [randomUUID(), actor, randomUUID(), requestId, workflow, revision]);
        id = inserted.rows[0]?.id ?? await existing();
        if (!id) throw new WorkflowNotPublished('Workflow недоступен для рабочего запуска.');
      }
      await client.query('COMMIT');
      return id;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async listRuns(actor: string, workflow: string | null, limit: number, after: string | null) {
    const {rows} = await this.pool.query<{id: string}>(`SELECT r.id,r.workflow,r.revision,r.step,r.status,r.created_at AS "createdAt",
      d.snapshot->'graph'->>'title' AS title
      FROM jarvis_runs r JOIN jarvis_definitions d ON d.workflow=r.workflow AND d.revision=r.revision
      WHERE r.actor=$1 AND ($2::text IS NULL OR r.workflow=$2) AND r.resumed_run IS NULL AND r.test_snapshot IS NULL
      AND ($4::uuid IS NULL OR (r.created_at,r.id)<(SELECT created_at,id FROM jarvis_runs
        WHERE actor=$1 AND id=$4 AND test_snapshot IS NULL AND ($2::text IS NULL OR workflow=$2)))
      ORDER BY r.created_at DESC,r.id DESC LIMIT $3`, [actor, workflow, limit + 1, after]);
    const runs = rows.slice(0, limit);
    return {runs, next: rows.length > limit ? runs.at(-1)!.id : null};
  }

  async cinemaRunFormat(id: string, actor: string) {
    const run = await this.owned(id, actor);
    if (run.workflow!=='cinema.search-and-download' || run.test_snapshot) return;
    return run.native ? 'native' : 'legacy';
  }

  private async owned(id: string, actor: string, db:Pool|PoolClient=this.pool) {
    const result = await db.query<Run>(joinedRun + ' WHERE r.id=$1 AND r.actor=$2', [id, actor]);
    if (!result.rows[0]) throw new RunNotFound('Запуск не найден');
    return result.rows[0];
  }

  async view(id: string, actor: string) {
    let run = await this.owned(id, actor);
    if (run.resumed_run) run=await this.owned(run.resumed_run,actor);
    if (run.native) {
      const view=await this.native.view(run.id, actor);
      const transport=view.type==='wait.reply' ? await this.telegram?.pending(run.id, view.stepId) : undefined;
      return transport ? {...view,transport} : view;
    }
    const node = compile(run.snapshot).graph.nodes.get(run.step)!;
    const base = { id:run.id, step: run.step, status: run.status, workflow: run.workflow, revision: run.revision };
    switch (node.type) {
      case 'ui.form': return { ...base, title: node.title, fields: node.fields };
      case 'ui.choice': {
        const source=node.items.$ref.split('.')[0]!;
        const remote=await this.pool.query(`SELECT 1 FROM jarvis_filmobot_commands
          WHERE run=$1 AND step=$2 AND command::text=$3 AND request->>'op'='search' LIMIT 1`,
          [run.id,source,(run.outputs[source] as {searchId?:string}|undefined)?.searchId ?? null]);
        return { ...base, ...(remote.rowCount ? {executor:'filmobot'} : {}), title: node.title, expiresAt: run.expires, choices: items(node, run).map(item => ({
          value: item[node.valueField], label: item[node.labelField], details: Object.fromEntries(node.detailFields.map(k => [k, item[k]])),
        })) };
      }
      case 'ui.result': return { ...base, title: node.title, receipt: resolveValue(node.receipt, run.outputs) };
      default: return run.remote ? {...base,executor:'filmobot',telegramAccepted:run.accepted,queued:run.queued,deadline:run.deadline} : base;
    }
  }

  async history(id: string, actor: string) {
    const run = await this.owned(id, actor);
    const canonical = run.native ? run.resumed_run ?? id : id;
    const result = await this.pool.query(`SELECT a.request, a.command, a.step, a.operation, a.attempt, a.started, a.finished, a.outcome, a.detail, a.native_input AS input,
      CASE WHEN r.test_snapshot IS NOT NULL AND r.outputs->a.step->>'port'=a.outcome THEN r.outputs->a.step->'value' END AS output
      FROM jarvis_attempts a JOIN jarvis_runs r ON r.id=a.run WHERE a.run=$1 ORDER BY a.started,a.request`, [canonical]);
    return result.rows;
  }

  async recent(actor: string, workflow: string) {
    const result = await this.pool.query(`WITH owned AS (
      SELECT id,step,status,created_at,revision,
        CASE WHEN native THEN outputs->'query'->'value'->>'query' ELSE outputs->'query'->>'query' END AS query
      FROM jarvis_runs WHERE actor=$1 AND workflow=$2 AND resumed_run IS NULL AND test_snapshot IS NULL
    ), submitted AS (SELECT * FROM owned WHERE nullif(trim(query),'') IS NOT NULL), ranked AS (
      SELECT *, row_number() OVER (PARTITION BY revision,
        CASE WHEN status='ready' AND step IN ('search','found') THEN 'query:'||lower(trim(query)) ELSE id::text END
        ORDER BY created_at DESC,id DESC) AS position FROM submitted
    ) SELECT id,step,status,created_at AS "createdAt",query FROM ranked WHERE position=1
      ORDER BY created_at DESC,id DESC LIMIT 20`, [actor, workflow]);
    return result.rows;
  }

  private async advance(run: Run, def: Definition, dest: string, output?: unknown, requireValidChoice = false, keepCommand = false, db:Pool|PoolClient=this.pool) {
    const outputs = output === undefined ? run.outputs : { ...run.outputs, [run.step]: output };
    const next = def.graph.nodes.get(dest)!;
    const status = next.type === 'ui.result' ? 'done' : ['ui.form','ui.choice'].includes(next.type) ? 'waiting' : 'ready';
    const expires = next.type === 'ui.choice' ? resolveValue(next.expiresAt, outputs) : null;
    // Условие по step и lease отсекает повторный клик и запоздалый ответ предыдущего worker.
    const changed = await db.query(`UPDATE jarvis_runs SET step=$5,status=$6,outputs=$7,expires=$8,
      command=$9,attempts=0,lease=NULL,uncertain=false,due=now()
      WHERE id=$1 AND actor=$2 AND step=$3 AND lease IS NOT DISTINCT FROM $4::uuid
      AND (NOT $10::boolean OR expires>clock_timestamp())`,
      [run.id, run.actor, run.step, run.lease, dest, status, outputs, expires, keepCommand ? run.command : randomUUID(), requireValidChoice]);
    return changed.rowCount === 1;
  }

  async submitCinemaQuery(id:string, actor:string, data:Record<string,unknown>) {
    const client=await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Two open forms may submit concurrently. Serialize only submissions by this actor.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['cinema.submit/'+actor]);
      const run=await this.owned(id,actor,client);
      let target=run.resumed_run ?? id;
      if (!run.resumed_run && run.status==='waiting' && run.step==='query') {
        const definition=compile(run.snapshot);
        const form=definition.graph.nodes.get(run.step);
        if (form?.type!=='ui.form') throw new InvalidAction('Ожидается форма');
        const fields=this.formValues(form,data);
        const existing=run.request_id===null && Object.keys(fields).length===1 && fields.query
          ? (await client.query<{id:string}>(`SELECT id FROM jarvis_runs
              WHERE actor=$1 AND workflow=$2 AND revision=$3 AND request_id IS NULL AND status='ready' AND step IN ('search','found')
              AND lower(trim(outputs->'query'->>'query'))=lower(trim($4::text))
              ORDER BY created_at DESC,id DESC LIMIT 1`,[actor,run.workflow,run.revision,fields.query])).rows[0]
          : undefined;
        if (existing) {
          target=existing.id;
          await client.query('UPDATE jarvis_runs SET resumed_run=$2 WHERE id=$1',[id,target]);
        } else {
          await this.advance(run,definition,form.on.submit!,fields,false,false,client);
        }
      }
      await client.query('COMMIT');
      return target;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  private formValues(node:Extract<WorkflowNode,{type:'ui.form'}>,data:Record<string,unknown>) {
    const fields: Record<string, string> = Object.create(null);
    for (const f of node.fields) {
      const raw = data[f.key];
      if (typeof raw !== 'string') throw new InvalidAction('Отсутствует поле ' + f.key);
      const value = f.trim ? raw.trim() : raw;
      const length = Array.from(value).length;
      if (length < (f.minLength ?? 0) || length > (f.maxLength ?? Infinity)) throw new InvalidAction('Недопустимая длина ' + f.key);
      fields[f.key] = value;
    }
    return fields;
  }

  async act(id: string, actor: string, step: string, event: string, data: Record<string, unknown> = {}, stepId?: string) {
    let run = await this.owned(id, actor);
    if (run.native) {
      if (run.resumed_run) run = await this.owned(run.resumed_run, actor);
      try {
        return await this.native.act(run.id, actor, step, event, data, stepId);
      } catch (error) {
        if (error instanceof NativeInvalidAction) throw new InvalidAction(error.message);
        throw error;
      }
    }
    if (run.step !== step || run.status !== 'waiting') return false;
    const def = compile(run.snapshot);
    const node = def.graph.nodes.get(step)!;
    if (node.type === 'ui.form' && event === 'submit') {
      return this.advance(run, def, node.on.submit!, this.formValues(node,data));
    }
    if (node.type === 'ui.choice') {
      if (run.expires && run.expires.getTime() <= Date.now()) return this.advance(run, def, node.on.expired!);
      if (event === 'cancel') return this.advance(run, def, node.on.cancel!);
      if (event === 'select' && items(node, run).some(item => item[node.valueField] === data.value)) {
        return this.advance(run, def, node.on.select!, { value: data.value }, true);
      }
    }
    throw new InvalidAction('Недопустимое действие или значение выбора');
  }

  async receiveCinemaUpdate(update: unknown, probe?: CinemaProbe) {
    if (await probe?.receive(update) || await this.telegram?.receive(this.native, update)) return;
    await this.cinema.receive(update);
  }

  async tick(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false;
    if (await this.native.tick(signal)) return true;
    const lease = randomUUID();
    const result = await this.pool.query<Run>(`WITH candidate AS (
      SELECT id FROM jarvis_runs WHERE NOT native AND due<=now() AND (status='ready' OR (status='waiting' AND expires<=now()))
      ORDER BY due,id LIMIT 1 FOR UPDATE SKIP LOCKED
    ), claimed AS (
      UPDATE jarvis_runs r SET lease=$1, due=now()+interval '75 seconds', attempts=attempts+1,
        uncertain=uncertain OR lease IS NOT NULL
      FROM candidate WHERE r.id=candidate.id RETURNING r.*
    ) SELECT claimed.*, d.snapshot FROM claimed JOIN jarvis_definitions d USING(workflow,revision)`, [lease]);
    const run = result.rows[0];
    if (!run) return false;
    const def = compile(run.snapshot);
    const node = def.graph.nodes.get(run.step)!;
    if (node.type === 'ui.choice') {
      await this.advance(run, def, node.on.expired!);
    } else if (node.type === 'flow.hasItems') {
      const values = resolveValue(node.items, run.outputs) as unknown[];
      await this.advance(run, def, values.length ? node.on.yes! : node.on.no!);
    } else if (node.type === 'service.call') {
      await this.executeCall(run, def, node);
    } else throw new Error('Шаг не предназначен для worker');
    return true;
  }

  private async executeCall(run: Run, def: Definition, node: Extract<WorkflowNode, { type: 'service.call' }>) {
    if (!def.catalog) throw new Error('Контракт операции отсутствует в опубликованной ревизии.');
    const op = def.catalog.operations.get(node.operationId)!;
    const errorPort = (code: string) => node.on['error.' + code] ?? node.on.error!;
    const local = def.catalog.config.id === 'filmobot' && this.env.APP_CINEMA_TRANSPORT === 'telegram';
    const delivery = local && node.operationId === 'enqueueDownload';
    const search=local && node.operationId === 'searchReleases';
    if (!delivery && !search && (run.attempts > 3 || (!op.idempotent && run.attempts > 1))) {
      await this.advance(run, def, errorPort(op.method === 'post' ? 'HANDOFF_UNCERTAIN' : 'ATTEMPTS_EXHAUSTED'));
      return;
    }
    const args = Object.fromEntries(Object.entries(node.args).map(([k, v]) => [k, resolveValue(v, run.outputs)]));
    const request = randomUUID();
    await this.pool.query('INSERT INTO jarvis_attempts(request,run,step,operation,attempt,command) VALUES($1,$2,$3,$4,$5,$6)',
      [request, run.id, run.step, node.operationId, run.attempts, run.command]);
    const config = def.catalog.config;
    const response = delivery ? await this.cinema.deliver(run,args)
      : search ? await this.cinema.search(run,args)
      : await callService(op, args, run.actor, run.command, request, this.connections.bearer(config.baseUrlEnv, config.credential.tokenEnv));
    if ('pending' in response) {
      await this.pool.query("UPDATE jarvis_attempts SET finished=now(),outcome='AWAITING_FILMOBOT',detail=$2 WHERE request=$1",[request,response.detail ?? null]);
      await this.pool.query("UPDATE jarvis_runs SET lease=NULL,due=now()+interval '15 seconds' WHERE id=$1 AND lease=$2",[run.id,run.lease]);
      await this.cinema.wake(run.command);
      return;
    }
    await this.pool.query('UPDATE jarvis_attempts SET finished=now(),outcome=$2,detail=$3 WHERE request=$1',
      [request, response.ok ? 'success' : response.code, response.ok ? null : response.detail ?? null]);
    if (response.ok) {
      await this.advance(run, def, node.on.success!, response.data);
    } else if (response.retryable && op.idempotent && run.attempts < 3) {
      await this.pool.query(`UPDATE jarvis_runs SET lease=NULL,due=now()+($3 * interval '1 second'),
        uncertain=uncertain OR $4 WHERE id=$1 AND lease=$2`,
        [run.id, run.lease, Math.max(response.delay, run.attempts), response.ambiguous]);
    } else {
      const uncertain = delivery ? response.code==='HANDOFF_UNCERTAIN' : op.method === 'post' && (run.uncertain || response.ambiguous);
      const dest = errorPort(uncertain ? 'HANDOFF_UNCERTAIN' : response.code);
      const lateReceipt = (delivery && uncertain || search && response.code==='FILMOBOT_SEARCH_NO_REPLY') && def.graph.nodes.get(dest)?.type === 'ui.result';
      await this.advance(run, def, dest, undefined, false, lateReceipt);
      if (lateReceipt) await this.cinema.wake(run.command);
    }
  }
}
