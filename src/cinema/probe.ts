import { ConnectionResolver } from '../config/connections.ts';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Pool } from 'pg';
import { traceTelegram, type Note } from './network-trace.ts';
import { filmobotPong, sendFilmobotPing, TelegramDeliveryError } from './telegram.ts';

type Side='app'|'worker';
const live="started>now()-interval '75 seconds'";

export class CinemaProbe {
  private readonly pool:Pool;
  private readonly env:NodeJS.ProcessEnv;
  private readonly connections:ConnectionResolver;
  private readonly trace:typeof traceTelegram;
  private readonly ping:typeof sendFilmobotPing;
  constructor(pool:Pool, env=process.env, trace=traceTelegram, ping=sendFilmobotPing) {
    this.pool=pool;this.env=env;this.connections=new ConnectionResolver(env);this.trace=trace;this.ping=ping;
  }

  async start(actor:string) {
    const id=randomUUID();
    const row=await this.pool.query(`INSERT INTO jarvis_cinema_probe(id,actor) VALUES($1,$2)
      ON CONFLICT(singleton) DO UPDATE SET id=$1,actor=$2,started=now(),app='queued',worker='queued',
      events='[]',ping_started=NULL,pong=NULL WHERE jarvis_cinema_probe.started<=now()-interval '75 seconds'
      OR (jarvis_cinema_probe.started<=now()-interval '5 seconds' AND jarvis_cinema_probe.app IN ('ok','failed')
      AND jarvis_cinema_probe.worker IN ('ok','failed')) RETURNING id`,[id,actor]);
    if(row.rowCount) {
      void this.run('app',id).catch(()=>console.error('Ошибка сохранения диагностики app'));
      return id;
    }
    const current=await this.pool.query('SELECT id FROM jarvis_cinema_probe WHERE actor=$1',[actor]);
    return current.rows[0]?.id as string|undefined;
  }

  async view(actor:string,id:string) {
    const row=await this.pool.query(`SELECT id,started,app,worker,events,NOT (${live}) AS expired
      FROM jarvis_cinema_probe WHERE id=$1 AND actor=$2`,[id,actor]);
    return row.rows[0];
  }

  async receive(update:unknown) {
    const id=filmobotPong(update,this.connections.telegramPeer()?.peer??'');
    if (!id)return false;
    await this.pool.query(`UPDATE jarvis_cinema_probe SET pong=coalesce(pong,now()) WHERE id=$1 AND ping_started IS NOT NULL AND ${live}`,[id]);
    return true;
  }

  async run(side:Side,id?:string) {
    const claim=await this.pool.query(`UPDATE jarvis_cinema_probe SET ${side}='running' WHERE ${side}='queued'
      AND ${live} AND ($1::uuid IS NULL OR id=$1) RETURNING id`,[id??null]);
    if(!claim.rowCount)return;
    const probeId=String(claim.rows[0].id);
    let writes=Promise.resolve();
    const note:Note=message=>{
      const event={at:new Date().toISOString(),side,message};
      writes=writes.then(async()=>{
        await this.pool.query('UPDATE jarvis_cinema_probe SET events=events||$2::jsonb WHERE id=$1',
          [probeId,JSON.stringify([event])]);
      });
      // Network callbacks cannot await I/O. The final await propagates storage failures.
      void writes.catch(()=>{});
    };
    let ok=false;
    try {
      note('Проверка началась в контейнере '+side);
      let inboxReady=true;
      if(side==='app') {
        const telegram=this.connections.telegram();
        const state=await this.pool.query(`SELECT ready FROM jarvis_filmobot_routes WHERE bot=$1 AND peer=$2`,
          [telegram?.token.split(':')[0]??'',telegram?.peer??'']);
        inboxReady=state.rows[0]?.ready===true;
        note(inboxReady?'Очередь · Jarvis разрешил отправку команд':'Очередь · Jarvis подключает getUpdates для ответов');
        const current=await this.pool.query(`SELECT c.tries,c.accepted_at,c.deadline FROM jarvis_cinema_probe p
          JOIN jarvis_runs r ON r.actor=p.actor JOIN jarvis_filmobot_commands c ON c.run=r.id AND c.command=r.command
          WHERE p.id=$1 AND r.status='ready' AND c.reply IS NULL ORDER BY c.deadline DESC LIMIT 1`,[probeId]);
        const job=current.rows[0];
        if(job)note('Последний активный запрос · попыток отправки '+job.tries+' · Telegram '+
          (job.accepted_at?'подтвердил приём':'ещё не подтвердил приём'));
      }
      ok=await this.trace(side,this.env,note) && inboxReady;
      if(side==='worker' && ok)ok=await this.roundTrip(probeId,note);
      else if(side==='worker')note('Ping до Filmobot пропущен · worker не подтвердил доступ к Bot API');
    } catch {
      note('Проверка прервана внутренней ошибкой '+side);
      ok=false;
    } finally {
      await writes;
      await this.pool.query(`UPDATE jarvis_cinema_probe SET ${side}=$2 WHERE id=$1`,[probeId,ok?'ok':'failed']);
    }
  }

  private async roundTrip(id:string,note:Note) {
    const telegram=this.connections.telegram();
    if(!telegram || this.env.APP_CINEMA_ENABLED!=='true' || this.env.APP_CINEMA_TRANSPORT!=='telegram') {
      note('Ping пропущен · передача Filmobot через Telegram не настроена');return false;
    }
    const until=Date.now()+22000;
    while (true) {
      const row=await this.pool.query(`SELECT app FROM jarvis_cinema_probe WHERE id=$1 AND ${live}`,[id]);
      if(row.rows[0]?.app==='ok')break;
      if(!row.rowCount || row.rows[0]?.app==='failed' || Date.now()>=until) {
        note('Ping пропущен · app не подтвердил приём ответов Filmobot');return false;
      }
      await sleep(400);
    }
    const reserved=await this.pool.query(`UPDATE jarvis_cinema_probe SET ping_started=now() WHERE id=$1 AND ${live} AND ping_started IS NULL`,[id]);
    if(!reserved.rowCount)return false;
    note('Отправляем служебный ping · '+id);
    try {
      await this.ping(telegram.token,telegram.peer,id,undefined,telegram.username);
      note('Telegram принял ping для Filmobot');
    }
    catch(error) {
      note(error instanceof TelegramDeliveryError?error.message:'Подтверждение отправки ping не получено');
      if(error instanceof TelegramDeliveryError && error.code==='rejected')return false;
    }
    note('Ожидаем pong от Filmobot через getUpdates');
    const timeout=Date.now()+15000;
    do {
      const row=await this.pool.query(`SELECT pong,ping_started FROM jarvis_cinema_probe WHERE id=$1 AND ${live}`,[id]);
      if(!row.rowCount)return false;
      if(row.rows[0].pong){
        note('Pong получен от Filmobot · полный путь '+(Number(row.rows[0].pong)-Number(row.rows[0].ping_started))+' мс');return true;
      }
      await sleep(400);
    } while(Date.now()<timeout);
    note('Ответ Filmobot за 15 с не получен. Проверьте в логе Filmobot строку Jarvis ping с этим ID.');
    return false;
  }
}
