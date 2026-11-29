import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { ConnectionResolver, familyTelegramConnection } from '../config/connections.ts';
import { object, port, type WorkflowOperation } from '../config/workflow-registry.ts';
import type { CompiledNativeNode } from '../config/workflow-v2.ts';
import type { NativeOperationContext, NativeOperationRegistration, NativeRuntime } from '../runner/native-runtime.ts';
import {
  parseCinemaReply, parseTorrentReceipt, sendCinemaCommand, sendTorrentDocument, TelegramDeliveryError,
} from './telegram.ts';

const searchEvent = 'filmobot.search.reply';
const deliveryEvent = 'filmobot.delivery.reply';
const timeoutMs = 300_000;
const maximumTorrent = 16 * 1024 * 1024;
const releaseId = z.string().regex(/^rutor:[1-9]\d{0,15}$/);
const uuid = z.string().uuid();
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const searchInput = z.object({
  query: z.string().min(1).max(200).refine(query => Boolean(query.trim()) && !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(query)),
  limit: z.number().int().min(1).max(5).default(5),
}).strict();
const selectInput = z.object({snapshotId: uuid, releaseId}).strict();
const documentInput = z.object({artifactRef: uuid}).strict();

const text = {type:'string'};
const uuidField = {type:'string',format:'uuid'};
const common = {
  version: 1, connection: 'required' as const, effect: 'external' as const, retry: 'idempotent' as const,
  outputs: {
    queued: port('В очереди', object({correlationId:uuidField,status:text})),
    error: port('Ошибка отправки', object({code:text})),
  },
};

const availableOperation: WorkflowOperation = {
  provider:'filmobot', operation:'filmobot.available', version:1, title:'Проверить доступность Filmobot',
  connection:'required', effect:'none', retry:'never', capabilities:['filmobot.available'],
  input:object(), outputs:{status:port('Доступность',object({value:{type:'boolean'}}))},
};

const operations = {
  search: { ...common, provider:'filmobot', operation:'filmobot.search', title:'Поставить поиск Filmobot в очередь',
    capabilities:['filmobot.search'], events:[searchEvent], input:object({query:{type:'string',minLength:1,maxLength:200},
      limit:{type:'integer',minimum:1,maximum:5}}, ['query']) },
  select: { ...common, provider:'filmobot', operation:'filmobot.select', title:'Поставить выбор Filmobot в очередь',
    capabilities:['filmobot.select'], events:[deliveryEvent], input:object({snapshotId:uuidField,releaseId:text}) },
  document: { ...common, provider:'telegram', operation:'telegram.sendDocument', title:'Поставить файл в очередь Telegram',
    capabilities:['telegram.sendDocument'], events:[deliveryEvent], input:object({artifactRef:uuidField}) },
} satisfies Record<string,WorkflowOperation>;

export const cinemaTelegramOperations: readonly WorkflowOperation[] = [availableOperation, ...Object.values(operations)];

type ActorRun = {actorId:string; runId:string};
export type NativeCinemaTransferSources = {
  snapshot(scope: ActorRun & {snapshotId:string}): Promise<{
    source:'local'|'remote'; peer:string|null; searchId:string|null; items:readonly {releaseId:string}[]; expires:Date;
  } | undefined>;
  artifact(scope: ActorRun & {artifactRef:string}): Promise<{bytes:Buffer; sha256:string; expires:Date} | undefined>;
};
type Transport = {sendCommand:typeof sendCinemaCommand; sendDocument:typeof sendTorrentDocument};
const defaultTransport: Transport = {sendCommand:sendCinemaCommand,sendDocument:sendTorrentDocument};
type SearchPayload = {kind:'search'; query:string; limit:number};
type SelectPayload = {kind:'select'; searchId:string; releaseId:string};
type DocumentPayload = {kind:'document'; artifactRef:string; sha256:string};
type Payload = SearchPayload | SelectPayload | DocumentPayload;
type Effect = {
  command:string; peer:string; bot:string; payload:Payload; tries:number; accepted_at:Date|null;
  uncertain:boolean; notice:string|null; notified_at:Date|null; run:string; actor:string; event:string; deadline:Date;
};
type Runtime = Pick<NativeRuntime,'receive'>;
const failure = (code:string) => ({kind:'output' as const,port:'error',value:{code}});
const queued = (correlationId:string) => ({kind:'output' as const,port:'queued',value:{correlationId,status:'queued'}});

export class NativeCinemaTelegram {
  private readonly pool: Pool;
  private readonly env: NodeJS.ProcessEnv;
  private readonly sources: NativeCinemaTransferSources;
  private readonly resolver: ConnectionResolver;
  private readonly transport: Transport;

  constructor(pool:Pool, sources:NativeCinemaTransferSources, env = process.env, transport = defaultTransport) {
    this.pool=pool;this.sources=sources;this.env=env;this.transport=transport;
    this.resolver=new ConnectionResolver(env);
  }

  registrations(): readonly NativeOperationRegistration[] {
    const transfers = (Object.keys(operations) as (keyof typeof operations)[]).map(kind => ({
      operation: operations[kind],
      expect: () => ({event:kind==='search'?searchEvent:deliveryEvent,timeoutMs}),
      resolveTimeout: (db:PoolClient,commandId:string) => this.resolveTimeout(db,commandId),
      execute: (node:CompiledNativeNode,input:Readonly<Record<string,unknown>>,scope:NativeOperationContext) =>
        this.enqueue(kind,node,input,scope),
    }));
    return [{
      operation:availableOperation,
      execute:node=>({kind:'output',port:'status',value:{value:this.connection(node.node.connectionId)!==undefined}}),
    }, ...transfers];
  }

  private connection(id:string|undefined=familyTelegramConnection) {
    if (this.env.APP_CINEMA_ENABLED!=='true' || this.env.APP_CINEMA_TRANSPORT!=='telegram') return undefined;
    return this.resolver.telegram(id);
  }

  private async enqueue(kind:keyof typeof operations,node:CompiledNativeNode,input:Readonly<Record<string,unknown>>,scope:NativeOperationContext) {
    const existing=await this.pool.query('SELECT 1 FROM jarvis_native_telegram_outbox WHERE command=$1',[scope.commandId]);
    if (existing.rowCount) return queued(scope.commandId);
    if (this.env.APP_CINEMA_ENABLED!=='true') return failure('HANDOFF_DISABLED');
    const connection=this.connection(node.node.connectionId);
    if (!connection) return failure('CONNECTION_NOT_CONFIGURED');

    let payload: Payload;
    let deadline=scope.deadline;
    if (kind==='search') {
      const data=searchInput.safeParse(input);
      if (!data.success) return failure('INVALID_INPUT');
      payload={kind,...data.data};
    } else if (kind==='select') {
      const data=selectInput.safeParse(input);
      if (!data.success) return failure('INVALID_INPUT');
      const snapshot=await this.sources.snapshot({...scope,snapshotId:data.data.snapshotId});
      if (!snapshot) return failure('SELECTION_EXPIRED');
      const searchId=uuid.safeParse(snapshot.searchId);
      if (snapshot.source!=='remote' || snapshot.peer!==connection.peer || !searchId.success ||
          !snapshot.items.some(item=>item.releaseId===data.data.releaseId)) return failure('INVALID_SELECTION');
      payload={kind,searchId:searchId.data,releaseId:data.data.releaseId};
      deadline=new Date(Math.min(deadline.getTime(),snapshot.expires.getTime()));
    } else {
      const data=documentInput.safeParse(input);
      if (!data.success) return failure('INVALID_INPUT');
      const artifact=await this.sources.artifact({...scope,artifactRef:data.data.artifactRef});
      if (!artifact || !sha256.safeParse(artifact.sha256).success || !artifact.bytes.length || artifact.bytes.length>maximumTorrent)
        return failure('ARTIFACT_UNAVAILABLE');
      payload={kind,artifactRef:data.data.artifactRef,sha256:artifact.sha256};
      deadline=new Date(Math.min(deadline.getTime(),artifact.expires.getTime()));
    }

    const saved=await this.pool.query('WITH bounded AS ('+
      'UPDATE jarvis_native_commands SET deadline=least(deadline,$2) WHERE command=$1 AND $2>clock_timestamp() RETURNING command'+
      ') INSERT INTO jarvis_native_telegram_outbox(command,bot,peer,payload) SELECT command,$3,$4,$5 FROM bounded '+
      'ON CONFLICT(command) DO NOTHING RETURNING command',
      [scope.commandId,deadline,connection.token.split(':')[0],connection.peer,payload]);
    return saved.rowCount ? queued(scope.commandId) : failure(kind==='document'?'ARTIFACT_UNAVAILABLE':'SELECTION_EXPIRED');
  }

  private async resolveTimeout(db:PoolClient,commandId:string) {
    // A worker reserves an attempt under the same row lock before making the network call.
    const {rows}=await db.query<{tries:number}>(
      'SELECT tries FROM jarvis_native_telegram_outbox WHERE command=$1 FOR UPDATE',[commandId]);
    if (rows[0]?.tries!==0) return;
    return {
      code:'FILMOBOT_REPLY_ROUTE_UNAVAILABLE',
      title:'Команда не отправлена',
      message:'Обратный маршрут Filmobot недоступен.',
    };
  }

  async pending(runId:string,generation:string) {
    const {rows}=await this.pool.query<{
      operation:Payload['kind']; tries:number; accepted:Date|null; uncertain:boolean; deadline:Date;
    }>('SELECT o.payload->>\'kind\' AS operation,o.tries,o.accepted_at AS accepted,o.uncertain,w.deadline '+
      'FROM jarvis_native_waits w JOIN jarvis_native_telegram_outbox o ON o.command=w.source_command '+
      'WHERE w.run=$1 AND w.generation=$2 AND w.status=\'open\'',[runId,generation]);
    const row=rows[0];
    if (!row) return;
    return {
      operation:row.operation, attempts:row.tries, deadline:row.deadline,
      status:row.uncertain?'uncertain' as const:row.accepted?'awaiting' as const:row.tries?'sending' as const:'queued' as const,
    };
  }

  async tick(runtime:Runtime, signal?:AbortSignal) {
    if (signal?.aborted) return false;
    if (await this.notify(runtime)) return true;
    const connection=this.connection();
    if (!connection) return false;
    const bot=connection.token.split(':')[0];
    const result=await this.pool.query<Effect>('WITH available AS ('+
      'SELECT o.command,c.run,r.actor,c.event,c.deadline FROM jarvis_native_telegram_outbox o '+
      'JOIN jarvis_native_commands c USING(command) JOIN jarvis_runs r ON r.id=c.run '+
      'JOIN jarvis_filmobot_routes route ON route.bot=o.bot AND route.peer=o.peer AND route.ready '+
      'WHERE o.bot=$1 AND o.peer=$2 AND o.tries<3 AND o.next_send<=clock_timestamp() '+
      'AND NOT o.uncertain AND o.notice IS NULL AND c.deadline>clock_timestamp() AND c.delivered_at IS NOT NULL '+
      'AND NOT EXISTS (SELECT 1 FROM jarvis_native_inbox i WHERE i.command=o.command AND i.event=c.event) '+
      'AND NOT EXISTS (SELECT 1 FROM jarvis_native_waits w WHERE w.source_command=o.command '+
      'AND (w.status<>\'open\' OR w.deadline<=clock_timestamp())) '+
      'ORDER BY o.next_send,o.command LIMIT 1 FOR UPDATE OF o SKIP LOCKED'+
      ') UPDATE jarvis_native_telegram_outbox o SET tries=o.tries+1,next_send=clock_timestamp()+interval \'60 seconds\' '+
      'FROM available a WHERE o.command=a.command RETURNING o.*,a.run,a.actor,a.event,a.deadline',[bot,connection.peer]);
    const effect=result.rows[0];
    if (!effect) return false;
    if (signal?.aborted) return true;
    let notice: string|undefined;
    try {
      const {payload,command,peer}=effect;
      const attemptSignal=AbortSignal.timeout(Math.max(1,effect.deadline.getTime()-Date.now()));
      const stop=signal?AbortSignal.any([signal,attemptSignal]):attemptSignal;
      if (payload.kind==='document') {
        const file=await this.sources.artifact({runId:effect.run,actorId:effect.actor,artifactRef:payload.artifactRef});
        if (!file || file.sha256!==payload.sha256 || file.bytes.length>maximumTorrent) {
          notice='ARTIFACT_UNAVAILABLE';
        } else {
          stop.throwIfAborted();
          await this.transport.sendDocument(connection.token,peer,command,payload.sha256,file.bytes,undefined,connection.username,stop);
        }
      } else {
        stop.throwIfAborted();
        const request=payload.kind==='search'
          ? {op:'search' as const,id:command,query:payload.query,limit:payload.limit}
          : {op:'select' as const,id:command,searchId:payload.searchId,releaseId:payload.releaseId};
        await this.transport.sendCommand(connection.token,peer,request,undefined,connection.username,stop);
      }
      if (!notice) {
        await this.pool.query('UPDATE jarvis_native_telegram_outbox SET accepted_at=coalesce(accepted_at,clock_timestamp()) WHERE command=$1',[command]);
      }
    } catch (error) {
      if (effect.tries===1 && error instanceof TelegramDeliveryError && error.code==='rejected') {
        notice=effect.payload.kind==='search'?'FILMOBOT_COMMAND_REJECTED':'HANDOFF_REJECTED';
      } else if (error instanceof TelegramDeliveryError) {
        console.warn('Telegram: отправка команды не подтверждена',{command:effect.command,code:error.code});
      }
    }
    if (notice) {
      await this.pool.query('UPDATE jarvis_native_telegram_outbox SET notice=$2 WHERE command=$1 AND tries=$3',
        [effect.command,notice,effect.tries]);
      await this.notify(runtime,effect.command);
    }
    return true;
  }

  private async notify(runtime:Runtime,command?:string) {
    const {rows}=await this.pool.query<{command:string;event:string;notice:string}>(
      'SELECT o.command,c.event,o.notice FROM jarvis_native_telegram_outbox o JOIN jarvis_native_commands c USING(command) '+
      'WHERE o.notice IS NOT NULL AND o.notified_at IS NULL AND ($1::uuid IS NULL OR o.command=$1) ORDER BY o.command LIMIT 1',
      [command??null]);
    const next=rows[0];
    if (!next) return false;
    await runtime.receive({command:next.command,event:next.event,eventId:'local:'+next.command,
      port:next.event===searchEvent?'error':'rejected',value:{code:next.notice}});
    await this.pool.query('UPDATE jarvis_native_telegram_outbox SET notified_at=clock_timestamp() WHERE command=$1',[next.command]);
    return true;
  }

  async receive(runtime:Runtime,update:unknown): Promise<boolean> {
    const peer=this.resolver.telegramPeer()?.peer;
    if (!peer) return false;
    const receipt=parseTorrentReceipt(update,peer);
    const reply=receipt?null:parseCinemaReply(update,peer);
    const command=receipt?.command??reply?.id;
    if (!command) return false;
    const result=await this.pool.query<Effect>(
      'SELECT o.*, c.run, c.event,c.deadline,r.actor FROM jarvis_native_telegram_outbox o '+
      'JOIN jarvis_native_commands c USING(command) JOIN jarvis_runs r ON r.id=c.run WHERE o.command=$1',[command]);
    const effect=result.rows[0];
    if (!effect) return false;
    if (!effect.tries || effect.peer!==peer) return true;
    const {payload,event}=effect;
    let port: string;
    let value: Record<string,unknown>;
    if (receipt) {
      if (event!==deliveryEvent || payload.kind!=='document' || payload.sha256!==receipt.digest) return true;
      port=receipt.status;
      value=port==='stored'?{receipt:command}:{code:'HANDOFF_'+port.toUpperCase()};
    } else if (reply) {
      if (payload.kind!==reply.op || event!==(reply.op==='search'?searchEvent:deliveryEvent)) return true;
      if (!reply.ok && reply.code==='REQUEST_IN_PROGRESS') return true;
      if (!reply.ok) {
        port=reply.op==='search'?'error':reply.code==='HANDOFF_UNCERTAIN'?'uncertain':'rejected';
        value={code:reply.op==='search' && reply.code==='SEARCH_UNAVAILABLE'?'FILMOBOT_SEARCH_UNAVAILABLE':reply.code};
      } else if (reply.op==='search' && payload.kind==='search') {
        if (reply.releases.length>payload.limit || Date.parse(reply.expiresAt)<=Date.now()) return true;
        port=reply.releases.length?'found':'empty';
        value=port==='found'?{items:reply.releases,expiresAt:reply.expiresAt,searchId:reply.searchId,peer}:{};
      } else if (reply.op==='select') {
        port='stored';
        value={receipt:reply.submissionId};
      } else return true;
    } else return true;

    if (port==='uncertain') {
      // Достоверная квитанция всё ещё может уточнить результат исходной команды.
      await this.pool.query('UPDATE jarvis_native_telegram_outbox SET uncertain=true WHERE command=$1',[command]);
      return true;
    }
    const eventId=createHash('sha256').update(JSON.stringify([command,event,port,value])).digest('hex');
    await runtime.receive({command,event,eventId,port,value});
    return true;
  }
}

export const nativeTelegramTables =
  'CREATE TABLE IF NOT EXISTS jarvis_native_telegram_outbox ('+
  'command uuid PRIMARY KEY REFERENCES jarvis_native_commands ON DELETE CASCADE,bot text NOT NULL,peer text NOT NULL,'+
  'payload jsonb NOT NULL,tries integer NOT NULL DEFAULT 0,next_send timestamptz NOT NULL DEFAULT now(),'+
  'accepted_at timestamptz,uncertain boolean NOT NULL DEFAULT false,notice text,notified_at timestamptz);'+
  'CREATE INDEX IF NOT EXISTS jarvis_native_telegram_due ON jarvis_native_telegram_outbox(next_send) WHERE tries<3 AND NOT uncertain AND notice IS NULL;';
