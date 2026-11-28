import { ConnectionResolver } from '../config/connections.ts';
import { createHash, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { downloadTorrent, searchReleases, TrackerError, type Release } from './rutor.ts';
import { parseTorrentReceipt, sendTorrentDocument, TelegramDeliveryError, type sendCinemaCommand } from './telegram.ts';
import { FilmobotCommands, type CinemaRun, type CinemaResult } from './filmobot-commands.ts';
import type { CallResult } from '../runner/service-call.ts';

const adapters = { search: searchReleases, download: downloadTorrent, send: sendTorrentDocument };
export type CinemaAdapters = typeof adapters & {sendCommand?:typeof sendCinemaCommand};
type Delivery = { receipt: 'stored'|'rejected'|'uncertain'|null; expired: boolean; local_failure: boolean; peer: string };
const failure = (code: string, retryable = false): Extract<CallResult,{ok:false}> => ({ok:false, code, retryable, ambiguous:false, delay:2});

export class CinemaBridge {
  private pool: Pool;
  private env: NodeJS.ProcessEnv;
  private readonly connections: ConnectionResolver;
  private io: CinemaAdapters;
  private remote: FilmobotCommands;

  constructor(pool: Pool, env: NodeJS.ProcessEnv, io:CinemaAdapters = adapters) {
    this.pool = pool;
    this.env = env;
    this.connections = new ConnectionResolver(env);
    this.io = io;
    this.remote=new FilmobotCommands(pool,env,io.sendCommand);
  }

  async search(run:CinemaRun, args: Record<string,unknown>): Promise<CinemaResult> {
    const limit = args.limit ?? 5;
    if (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 200 ||
        typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 5) return failure('INVALID_INPUT');
    const remote=await this.remote.find(run.command);
    if (remote) return this.remote.resume(run,remote);
    if (run.attempts>3) return failure('ATTEMPTS_EXHAUSTED');
    let releases: Release[];
    try { releases = await this.io.search(args.query,limit); }
    catch (error) {
      if (this.remote.available) {
        const detail=error instanceof TrackerError ? error.detail || error.message : 'Локальный поиск не получил ответ RuTor.';
        return this.remote.start(run,{op:'search',id:run.command,query:args.query,limit},detail);
      }
      if (error instanceof TrackerError) {
        const setup=this.env.APP_CINEMA_ENABLED==='true'
          ? 'Для резервного поиска проверьте JARVIS_CFG_TELEGRAM__FILMOBOT_ID и токен Jarvis у worker.'
          : 'Для резервного поиска включите APP_CINEMA_ENABLED=true и подключите Filmobot.';
        return {ok:false,code:error.code,retryable:error.retryable,ambiguous:false,delay:2,detail:[error.detail,setup].filter(Boolean).join('\n')};
      }
      return failure('SEARCH_UNAVAILABLE',true);
    }
    const searchId = randomUUID();
    await this.pool.query('DELETE FROM jarvis_cinema_searches WHERE expires<=now()');
    const {rows} = await this.pool.query<{expires:Date}>(`INSERT INTO jarvis_cinema_searches(id,actor,expires,releases)
      VALUES ($1,$2,now()+interval '30 minutes',$3) RETURNING expires`,[searchId,run.actor,JSON.stringify(releases)]);
    return {ok:true,data:{searchId,expiresAt:rows[0]!.expires.toISOString(),releases:releases.map(({infoHash,...fields})=>fields)}};
  }

  async setReplyRouteReady(ready:boolean) {
    await this.remote.setReplyRouteReady(ready);
  }

  async deliver(run:CinemaRun, args: Record<string,unknown>): Promise<CinemaResult> {
    const {command} = run;
    const remote=await this.remote.find(command);
    if (remote) return this.remote.resume(run,remote);
    const telegram = this.connections.telegram();
    if (!telegram) return failure('CONNECTION_NOT_CONFIGURED');
    const { peer, token, username } = telegram;
    if (typeof args.searchId !== 'string' || typeof args.releaseId !== 'string') return failure('INVALID_INPUT');
    const state = async () => (await this.pool.query<Delivery>(
      'SELECT peer,receipt,local_failure,deadline<=now() AS expired FROM jarvis_cinema_deliveries WHERE command=$1',[command])).rows[0];
    let delivery = await state();
    if (!delivery) {
      if (this.env.APP_CINEMA_ENABLED!=='true') return failure('HANDOFF_DISABLED');
      const snapshot = await this.pool.query<{releases:Release[]; remote_id:string|null; peer:string|null}>(
        'SELECT releases,remote_id,peer FROM jarvis_cinema_searches WHERE id=$1 AND actor=$2 AND expires>now()',[args.searchId,run.actor]);
      if (!snapshot.rowCount) return failure('SELECTION_EXPIRED');
      const release = snapshot.rows[0]!.releases.find(item=>item.releaseId===args.releaseId);
      if (!release) return failure('INVALID_SELECTION');
      if (snapshot.rows[0]!.remote_id) {
        if (snapshot.rows[0]!.peer!==peer) return failure('SELECTION_EXPIRED');
        return this.remote.start(run,{op:'select',id:command,searchId:snapshot.rows[0]!.remote_id,releaseId:release.releaseId});
      }
      let file: Buffer;
      try { file = await this.io.download(release.releaseId, release.infoHash); }
      catch { return failure('TORRENT_UNAVAILABLE',run.attempts<3); }
      const digest = createHash('sha256').update(file).digest('hex');
      await this.pool.query(`INSERT INTO jarvis_cinema_deliveries(command,run,step,peer,digest,document)
        VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(command) DO NOTHING`,[command,run.id,run.step,peer,digest,file]);
      delivery = (await state())!;
    }
    if (this.env.APP_CINEMA_ENABLED==='true' && !delivery.receipt && !delivery.expired && !delivery.local_failure && delivery.peer===peer) {
      // Reserve the attempt before network I/O. A dead worker may already have sent these exact bytes.
      const {rows} = await this.pool.query<{digest:string;document:Buffer;tries:number}>(`UPDATE jarvis_cinema_deliveries
        SET tries=tries+1,next_send=now()+interval '60 seconds' WHERE command=$1 AND receipt IS NULL
        AND tries<3 AND next_send<=now() AND deadline>now() AND local_failure=false RETURNING digest,document,tries`,[command]);
      const attempt = rows[0];
      if (attempt) {
        try { await this.io.send(token,peer,command,attempt.digest,attempt.document,undefined,username); }
        catch (error) {
          if (error instanceof TelegramDeliveryError && error.code==='rejected' && attempt.tries===1) {
            await this.pool.query('UPDATE jarvis_cinema_deliveries SET local_failure=true,document=NULL WHERE command=$1 AND receipt IS NULL',[command]);
          }
        }
        delivery = (await state())!;
      }
    }
    if (delivery.receipt==='stored') return {ok:true,data:{submissionId:command,releaseId:args.releaseId,status:'submitted'}};
    if (delivery.receipt==='rejected' || delivery.local_failure) return failure('HANDOFF_REJECTED');
    if (delivery.expired || delivery.receipt==='uncertain' || delivery.peer!==peer) {
      await this.pool.query('UPDATE jarvis_cinema_deliveries SET document=NULL WHERE command=$1',[command]);
      return failure('HANDOFF_UNCERTAIN');
    }
    return {pending:true};
  }

  async receive(update: unknown) {
    const peer = this.connections.telegramPeer()?.peer;
    if (!peer) return;
    if (await this.remote.receive(update,peer)) return;
    const ack = parseTorrentReceipt(update,peer);
    if (!ack) return;
    const updated = await this.pool.query(`UPDATE jarvis_cinema_deliveries SET receipt=$4,document=NULL
      WHERE command=$1 AND digest=$2 AND peer=$3 AND tries>0 AND (receipt IS NULL OR receipt='uncertain' OR receipt=$4)`,
      [ack.command,ack.digest,peer,ack.status]);
    if (updated.rowCount) await this.wake(ack.command);
  }

  async wake(command:string) {
    await this.remote.wake(command);
    // Only an uncertain terminal result retains the delivery command. Late receipts resume the pinned graph.
    await this.pool.query(`UPDATE jarvis_runs r SET step=d.step,status='ready',due=now() FROM jarvis_cinema_deliveries d
      WHERE d.command=$1 AND r.id=d.run AND r.command=d.command AND r.lease IS NULL AND
      (r.status='ready' AND d.receipt IS NOT NULL OR r.status='done' AND d.receipt IN ('stored','rejected'))`,[command]);
  }
}
