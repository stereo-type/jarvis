import { ConnectionResolver } from '../config/connections.ts';
import type { Pool } from 'pg';
import type { CallResult } from '../runner/service-call.ts';
import { parseCinemaReply, sendCinemaCommand, TelegramDeliveryError, type CinemaCommand, type CinemaReply } from './telegram.ts';

export type CinemaRun = {id:string; actor:string; step:string; command:string; attempts:number};
export type CinemaResult = CallResult | {pending:true; detail?:string};
type CommandRow = { command:string; peer:string; request:CinemaCommand; reply:CinemaReply|null; expired:boolean; refused:boolean; tries:number; local_detail:string };

export class FilmobotCommands {
  private pool:Pool;
  private env:NodeJS.ProcessEnv;
  private readonly connections:ConnectionResolver;
  private send:typeof sendCinemaCommand;

  constructor(pool:Pool, env:NodeJS.ProcessEnv, send=sendCinemaCommand) {
    this.pool=pool;
    this.env=env;
    this.connections=new ConnectionResolver(env);
    this.send=send;
  }

  get available() {
    return this.env.APP_CINEMA_ENABLED==='true' && this.connections.telegram()!==undefined;
  }

  private get route() {
    const telegram=this.connections.telegram();
    return [telegram?.token.split(':')[0] ?? '', telegram?.peer ?? ''];
  }

  async setReplyRouteReady(ready:boolean) {
    await this.pool.query(`INSERT INTO jarvis_filmobot_routes(bot,peer,ready) VALUES($1,$2,$3)
      ON CONFLICT(bot,peer) DO UPDATE SET ready=excluded.ready`,[...this.route,ready]);
  }

  async replyRouteReady() {
    const result=await this.pool.query<{ready:boolean}>('SELECT ready FROM jarvis_filmobot_routes WHERE bot=$1 AND peer=$2',this.route);
    return result.rows[0]?.ready===true;
  }

  async find(command:string) {
    const {rows}=await this.pool.query<CommandRow>(`SELECT command,peer,request,reply,refused,tries,local_detail,deadline<=now() AS expired
      FROM jarvis_filmobot_commands WHERE command=$1`,[command]);
    return rows[0];
  }

  async start(run:CinemaRun, request:CinemaCommand, detail=''):Promise<CinemaResult> {
    const telegram=this.connections.telegram();
    if (!telegram) return {ok:false,code:'CONNECTION_NOT_CONFIGURED',retryable:false,ambiguous:false,delay:0};
    await this.pool.query(`INSERT INTO jarvis_filmobot_commands(command,run,step,peer,request,local_detail)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(command) DO NOTHING`,
      [run.command,run.id,run.step,telegram.peer,request,detail]);
    return this.resume(run,(await this.find(run.command))!);
  }

  async resume(run:CinemaRun, row:CommandRow):Promise<CinemaResult> {
    const telegram=this.connections.telegram();
    const peer=this.connections.telegramPeer()?.peer;
    const fail=(code:string):CallResult=>({ok:false,code,retryable:false,ambiguous:false,delay:0,detail:row.local_detail});
    if (!row.reply && !row.refused && !row.expired && this.available && telegram && row.peer===telegram.peer && await this.replyRouteReady()) {
      // Claim before I/O. Retries address the same bot with the same command and selection.
      const claim=await this.pool.query<{tries:number}>(`UPDATE jarvis_filmobot_commands
        SET tries=tries+1,next_send=now()+interval '60 seconds' WHERE command=$1 AND reply IS NULL AND NOT refused
        AND tries<3 AND next_send<=now() AND deadline>now() RETURNING tries`,[run.command]);
      if (claim.rowCount) {
        const context={run:run.id,command:run.command,op:row.request.op,peer:row.peer,attempt:claim.rows[0]!.tries};
        let accepted=false;
        try {
          await this.send(telegram.token,row.peer,row.request,undefined,telegram.username);
          accepted=true;
        }
        catch (err) {
          console.warn('Telegram не подтвердил отправку Filmobot',JSON.stringify({...context,reason:err instanceof TelegramDeliveryError?err.message:'unknown'}));
          if (err instanceof TelegramDeliveryError && err.code==='rejected' && claim.rows[0]!.tries===1)
            await this.pool.query('UPDATE jarvis_filmobot_commands SET refused=true WHERE command=$1 AND reply IS NULL',[run.command]);
        }
        if (accepted) {
          await this.pool.query('UPDATE jarvis_filmobot_commands SET accepted_at=coalesce(accepted_at,now()) WHERE command=$1',[run.command]);
          console.info('Telegram принял команду для Filmobot',JSON.stringify(context));
        }
        row=(await this.find(run.command))!;
      }
    }
    const reply=row.reply;
    if (!reply) {
      if (row.refused) return fail('FILMOBOT_COMMAND_REJECTED');
      if (row.expired && row.tries===0) return fail('FILMOBOT_REPLY_ROUTE_UNAVAILABLE');
      if (row.expired || row.peer!==peer || !this.available)
        return fail(row.request.op==='select'?'HANDOFF_UNCERTAIN':'FILMOBOT_SEARCH_NO_REPLY');
      return {pending:true,detail:row.local_detail};
    }
    if (!reply.ok) return fail(reply.code==='SEARCH_UNAVAILABLE'?'FILMOBOT_SEARCH_UNAVAILABLE':reply.code);
    if (reply.op==='select' && row.request.op==='select') {
      return {ok:true,data:{submissionId:reply.submissionId,releaseId:row.request.releaseId,status:'submitted'}};
    }
    if (reply.op!=='search' || row.request.op!=='search') return fail('FILMOBOT_COMMAND_REJECTED');
    // Actor and local TTL are set by Jarvis; the remote snapshot ID alone cannot authorize selection.
    await this.pool.query('DELETE FROM jarvis_cinema_searches WHERE expires<=now()');
    const saved=await this.pool.query<{expires:Date}>(`INSERT INTO jarvis_cinema_searches(id,actor,expires,releases,remote_id,peer)
      SELECT $1,$2,least($3::timestamptz,now()+interval '30 minutes'),$4,$5,$6 WHERE $3::timestamptz>now()
      ON CONFLICT(id) DO UPDATE SET id=excluded.id WHERE jarvis_cinema_searches.actor=excluded.actor
      AND jarvis_cinema_searches.remote_id=excluded.remote_id RETURNING expires`,
      [run.command,run.actor,reply.expiresAt,JSON.stringify(reply.releases),reply.searchId,row.peer]);
    if (!saved.rowCount) return fail('SELECTION_EXPIRED');
    return {ok:true,data:{searchId:run.command,expiresAt:saved.rows[0]!.expires.toISOString(),releases:reply.releases}};
  }

  async receive(update:unknown, peer:string) {
    const reply=parseCinemaReply(update,peer);
    if (!reply) return false;
    // An in-progress reply is provisional. Filmobot can reply to the next retry with its durable receipt.
    if (!reply.ok && reply.code==='REQUEST_IN_PROGRESS') return true;
    const count=reply.ok && reply.op==='search'?reply.releases.length:0;
    const saved=await this.pool.query(`UPDATE jarvis_filmobot_commands SET reply=$4 WHERE command=$1 AND peer=$2
      AND request->>'op'=$3 AND tries>0 AND (reply IS NULL OR reply->>'code'='HANDOFF_UNCERTAIN')
      AND (request->>'op'<>'search' OR (request->>'limit')::integer>=$5)`,
      [reply.id,peer,reply.op,reply,count]);
    if (saved.rowCount) console.info('Jarvis сохранил ответ Filmobot',
      JSON.stringify({command:reply.id,op:reply.op,result:reply.ok?'ok':reply.code,...(reply.ok && reply.op==='search'?{count}:{})}));
    // Re-delivery can follow a crash between persisting the reply and waking the run.
    await this.wake(reply.id);
    return true;
  }

  async wake(command:string) {
    await this.pool.query(`UPDATE jarvis_runs r SET step=c.step,command=c.command,status='ready',due=now() FROM jarvis_filmobot_commands c
      WHERE c.command=$1 AND r.id=c.run AND r.lease IS NULL AND c.reply IS NOT NULL AND (
        r.command=c.command AND (r.status='ready' OR r.status='done' AND c.request->>'op'='select'
          AND c.reply->>'code' IS DISTINCT FROM 'HANDOFF_UNCERTAIN')
        OR r.status='done' AND c.request->>'op'='search' AND c.reply->>'ok'='true'
          AND (c.reply->>'expiresAt')::timestamptz>now() AND NOT (r.outputs ? c.step)
          AND (SELECT a.command FROM jarvis_attempts a WHERE a.run=r.id ORDER BY a.started DESC LIMIT 1)=c.command
          AND EXISTS (SELECT 1 FROM jarvis_attempts a WHERE a.run=r.id AND a.command=c.command
            AND a.outcome='FILMOBOT_SEARCH_NO_REPLY'))`,[command]);
  }
}
