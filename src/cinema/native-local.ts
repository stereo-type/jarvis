import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { object, port, type WorkflowOperation } from '../config/workflow-registry.ts';
import { downloadTorrent, searchReleases, TrackerError } from './rutor.ts';

const releaseId = z.string().regex(/^rutor:[1-9]\d{0,15}$/);
const item = z.object({
  releaseId, title: z.string(), size: z.string(), seeds: z.number().int().nonnegative(),
  leeches:z.number().int().nonnegative(), infoHash:z.string().regex(/^[a-f0-9]{40}$/).optional(),
}).strict();
const source = z.enum(['local','remote']);
const snapshotInput = z.object({
  items:z.array(item).min(1).max(5), expiresAt:z.string().datetime({offset:true}), searchId:z.string().uuid().optional(), peer:z.string().regex(/^[1-9]\d{0,15}$/).optional(),
}).strict();
const searchInput = z.object({query:z.string().trim().min(1).max(200),limit:z.number().int().min(1).max(5).default(5),
  dedupe:z.boolean().default(false)}).strict();
const fetchInput = z.object({snapshotId:z.string().uuid(),releaseId}).strict();

const text = {type:'string'};
const integer = {type:'integer',minimum:0};
const uuid = {type:'string',format:'uuid'};
const datetime = {type:'string',format:'date-time'};
export const cinemaRelease = object({releaseId:text,title:text,size:text,seeds:integer,leeches:integer});
export const localCinemaRelease = object({...cinemaRelease.properties,infoHash:text});
export const localCinemaReleases = {type:'array',items:localCinemaRelease};
const localFailure = object({code:text,detail:text},['code']);

export const localCinemaOperations: readonly WorkflowOperation[] = [
  {
    provider:'rutor', operation:'tracker.search', version:1, title:'Искать на RuTor',
    connection:'optional', effect:'read', retry:'safe', capabilities:['tracker.search'],
    input:object({query:{type:'string',minLength:1,maxLength:200},limit:{type:'integer',minimum:1,maximum:5},
      dedupe:{type:'boolean'}},['query']),
    outputs:{
      found:port('Найдены раздачи',object({items:localCinemaReleases,expiresAt:datetime})),
      empty:port('Пусто'),
      error:port('Ошибка трекера',localFailure),
    },
  },
  {
    provider:'rutor', operation:'tracker.fetchTorrent', version:1, title:'Получить файл раздачи',
    connection:'optional', effect:'read', retry:'idempotent', capabilities:['tracker.fetchTorrent'],
    input:object({snapshotId:uuid,releaseId:text}),
    outputs:{
      fetched:port('Файл получен',object({artifactRef:uuid,sha256:text,size:integer})),
      error:port('Файл недоступен',localFailure),
    },
  },
];

type Scope = {runId:string;actorId:string};
type CommandScope = Scope & {commandId:string};
type SearchScope = CommandScope & {workflowId:string;revision:number; signal?:AbortSignal};
type Snapshot = {id:string;source:z.infer<typeof source>;searchId:string|null;peer:string|null;items:z.infer<typeof item>[];expires:Date};
type Artifact = {bytes:Buffer;sha256:string;expires:Date};
const defaultAdapters={search:searchReleases,download:downloadTorrent};

function output(port: string, value: Record<string,unknown> = {}) {
  return {kind:'output' as const,port,value};
}

function failure(code: string, detail?: string) {
  return {...output('error',detail ? {code,detail} : {code}),...(detail && {detail})};
}

export class NativeCinemaLocal {
  constructor(pool: Pool, env: NodeJS.ProcessEnv = process.env, adapters = defaultAdapters) {
    this.pool=pool;
    this.env=env;
    this.adapters=adapters;
  }

  private readonly pool: Pool;
  private readonly env: NodeJS.ProcessEnv;
  private readonly adapters: typeof defaultAdapters;

  async save(node: {node:{config:Record<string,unknown>}}, input: Readonly<Record<string,unknown>>, scope: CommandScope) {
    const parsed=snapshotInput.safeParse(input);
    const releaseSource=source.safeParse(node.node.config.source);
    if (!parsed.success || !releaseSource.success) return failure('INVALID_SNAPSHOT');
    const {items,expiresAt,searchId,peer}=parsed.data;
    if (releaseSource.data==='local' && items.some(row=>!row.infoHash) ||
        releaseSource.data==='remote' && !searchId ||
        new Set(items.map(row=>row.releaseId)).size!==items.length) return failure('INVALID_SNAPSHOT');
    const saved=await this.pool.query<{expires:Date}>(`WITH expired AS (
      DELETE FROM jarvis_native_cinema_choices WHERE expires<=now() AND id<>$1
    ) INSERT INTO jarvis_native_cinema_choices(id,run,actor,source,search_id,peer,items,expires)
      SELECT $1,$2,$3,$4,$5,$6,$7,least($8::timestamptz,clock_timestamp()+interval '30 minutes')
      WHERE $8::timestamptz>clock_timestamp()
      ON CONFLICT(id) DO UPDATE SET id=excluded.id WHERE jarvis_native_cinema_choices.run=excluded.run
        AND jarvis_native_cinema_choices.actor=excluded.actor AND jarvis_native_cinema_choices.expires>clock_timestamp()
      RETURNING expires`,[scope.commandId,scope.runId,scope.actorId,releaseSource.data,searchId ?? null,peer ?? null,JSON.stringify(items),expiresAt]);
    const expires=saved.rows[0]?.expires;
    return expires ? output('saved',{snapshotId:scope.commandId,expiresAt:expires.toISOString()}) : failure('SELECTION_EXPIRED');
  }

  async snapshot(scope: Scope & {snapshotId:string}, db: Pick<PoolClient,'query'> = this.pool) {
    const result=await db.query<Snapshot>(`SELECT id,source,search_id AS "searchId",peer,items,expires
      FROM jarvis_native_cinema_choices WHERE id=$1 AND actor=$2 AND run=$3 AND expires>clock_timestamp()`,
      [scope.snapshotId,scope.actorId,scope.runId]);
    return result.rows[0];
  }

  async choices(scope: Scope & {snapshotId:string}, db: Pick<PoolClient,'query'> = this.pool) {
    const snapshot=await this.snapshot(scope,db);
    return snapshot?.items.map(row=>({value:row.releaseId,label:row.title,details:{size:row.size,seeds:row.seeds}})) ?? [];
  }

  private async claim(query: string, scope: SearchScope) {
    // Исполнитель мог завершить поиск после падения между сохранением выдачи и завершением попытки.
    const key=query.normalize('NFKC').toLocaleLowerCase('ru-RU');
    const {rows}=await this.pool.query<{run:string}>(`WITH expired AS (
      DELETE FROM jarvis_native_cinema_queries WHERE expires<=now() AND (actor,workflow,revision,query)<>($1,$2,$3,$4)
    ) INSERT INTO jarvis_native_cinema_queries(actor,workflow,revision,query,run,expires)
      VALUES($1,$2,$3,$4,$5,clock_timestamp()+interval '30 minutes')
      ON CONFLICT (actor,workflow,revision,query) DO UPDATE SET
        run=CASE WHEN jarvis_native_cinema_queries.expires<=clock_timestamp()
          OR EXISTS (SELECT 1 FROM jarvis_runs r WHERE r.id=jarvis_native_cinema_queries.run AND r.status='done')
          OR EXISTS (SELECT 1 FROM jarvis_native_cinema_choices c WHERE c.run=jarvis_native_cinema_queries.run)
          THEN excluded.run ELSE jarvis_native_cinema_queries.run END,
        expires=excluded.expires
      RETURNING run`,[scope.actorId,scope.workflowId,scope.revision,key,scope.runId]);
    return rows[0]!.run;
  }

  async search(input: Readonly<Record<string,unknown>>, scope: SearchScope) {
    const parsed=searchInput.safeParse(input);
    if (!parsed.success) return failure('INVALID_INPUT');
    if (this.env.APP_CINEMA_ENABLED==='false') return failure('CINEMA_DISABLED');
    const {query,limit,dedupe}=parsed.data;
    if (dedupe) {
      const canonical=await this.claim(query,scope);
      if (canonical!==scope.runId) return {kind:'resume' as const,runId:canonical};
    }
    try {
      scope.signal?.throwIfAborted();
      const items=await this.adapters.search(query,limit,undefined,scope.signal);
      return items.length
        ? output('found',{items,expiresAt:new Date(Date.now()+30*60_000).toISOString()})
        : output('empty');
    } catch (error) {
      scope.signal?.throwIfAborted();
      if (error instanceof TrackerError) return failure(error.code,error.detail || error.message);
      return failure('SEARCH_UNAVAILABLE');
    }
  }

  async fetch(input: Readonly<Record<string,unknown>>, scope: CommandScope & {signal?:AbortSignal}) {
    const parsed=fetchInput.safeParse(input);
    if (!parsed.success) return failure('INVALID_INPUT');
    if (this.env.APP_CINEMA_ENABLED!=='true') return failure('HANDOFF_DISABLED');
    const snapshot=await this.snapshot({...scope,snapshotId:parsed.data.snapshotId});
    if (!snapshot) return failure('SELECTION_EXPIRED');
    const release=snapshot.items.find(row=>row.releaseId===parsed.data.releaseId);
    if (snapshot.source!=='local' || !release?.infoHash) return failure('INVALID_SELECTION');
    const existing=await this.artifact({...scope,artifactRef:scope.commandId});
    if (existing) return output('fetched',{artifactRef:scope.commandId,sha256:existing.sha256,size:existing.bytes.length});

    let bytes: Buffer;
    try {
      scope.signal?.throwIfAborted();
      bytes=await this.adapters.download(release.releaseId,release.infoHash,undefined,scope.signal);
    } catch {
      scope.signal?.throwIfAborted();
      return failure('TORRENT_UNAVAILABLE');
    }
    if (!bytes.length || bytes.length>16*1024*1024) return failure('TORRENT_UNAVAILABLE');
    const sha256=createHash('sha256').update(bytes).digest('hex');
    const saved=await this.pool.query<{sha256:string;size:number}>(`WITH expired AS (
      DELETE FROM jarvis_native_cinema_artifacts WHERE expires<=now() AND id<>$1
    ) INSERT INTO jarvis_native_cinema_artifacts(id,run,actor,bytes,sha256,expires)
      VALUES($1,$2,$3,$4,$5,clock_timestamp()+interval '30 minutes')
      ON CONFLICT(id) DO UPDATE SET id=excluded.id WHERE jarvis_native_cinema_artifacts.run=excluded.run
        AND jarvis_native_cinema_artifacts.actor=excluded.actor AND jarvis_native_cinema_artifacts.expires>clock_timestamp()
      RETURNING sha256,octet_length(bytes) AS size`,[scope.commandId,scope.runId,scope.actorId,bytes,sha256]);
    return saved.rows[0] ? output('fetched',{artifactRef:scope.commandId,...saved.rows[0]}) : failure('TORRENT_UNAVAILABLE');
  }

  async artifact(scope: Scope & {artifactRef:string}) {
    const result=await this.pool.query<Artifact>(`SELECT bytes,sha256,expires FROM jarvis_native_cinema_artifacts
      WHERE id=$1 AND actor=$2 AND run=$3 AND expires>clock_timestamp()`,[scope.artifactRef,scope.actorId,scope.runId]);
    return result.rows[0];
  }
}

export const nativeCinemaTables=`
  CREATE TABLE IF NOT EXISTS jarvis_native_cinema_choices (
    id uuid PRIMARY KEY, run uuid NOT NULL REFERENCES jarvis_runs ON DELETE CASCADE,
    actor text NOT NULL, source text NOT NULL CHECK(source IN ('local','remote')),
    search_id uuid, peer text, items jsonb NOT NULL, expires timestamptz NOT NULL
  );
  CREATE INDEX IF NOT EXISTS jarvis_native_cinema_choice_run ON jarvis_native_cinema_choices(run);
  CREATE INDEX IF NOT EXISTS jarvis_native_cinema_choice_expiry ON jarvis_native_cinema_choices(expires);
  CREATE TABLE IF NOT EXISTS jarvis_native_cinema_artifacts (
    id uuid PRIMARY KEY, run uuid NOT NULL REFERENCES jarvis_runs ON DELETE CASCADE,
    actor text NOT NULL, bytes bytea NOT NULL, sha256 text NOT NULL, expires timestamptz NOT NULL
  );
  CREATE INDEX IF NOT EXISTS jarvis_native_cinema_artifact_expiry ON jarvis_native_cinema_artifacts(expires);
  CREATE TABLE IF NOT EXISTS jarvis_native_cinema_queries (
    actor text NOT NULL, workflow text NOT NULL, revision integer NOT NULL, query text NOT NULL,
    run uuid NOT NULL REFERENCES jarvis_runs ON DELETE CASCADE, expires timestamptz NOT NULL,
    PRIMARY KEY(actor,workflow,revision,query)
  );
  CREATE INDEX IF NOT EXISTS jarvis_native_cinema_query_expiry ON jarvis_native_cinema_queries(expires);
`;
