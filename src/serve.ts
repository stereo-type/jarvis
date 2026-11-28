import { Pool, type PoolClient } from 'pg';
import { CinemaProbe } from './cinema/probe.ts';
import { WorkflowEditor } from './editor.ts';
import { QueueJobs } from './n8n/jobs.ts';
import { Runner } from './runner/engine.ts';
import { migrate } from './runner/storage.ts';
import { miniAppServer } from './telegram/server.ts';
import { telegramAuth } from './telegram/auth.ts';
import { pollCinemaUpdates, TelegramInboxError } from './cinema/updates.ts';
import { cinemaWebhookSecret, initialCinemaStatus } from './cinema/webhook.ts';
import { setTimeout as sleep } from 'node:timers/promises';

if (!process.env.DATABASE_URL && !process.env.PGHOST) throw new Error('Укажите подключение PostgreSQL');
const auth = telegramAuth(process.env.JARVIS_BOT_TOKEN ?? '',process.env.JARVIS_ALLOWED_USER_IDS ?? '');
const pool = new Pool({connectionString:process.env.DATABASE_URL});
pool.on('error', () => console.error('Потеряно соединение с PostgreSQL'));
try {
  await migrate(pool);
  const runner = new Runner(pool);
  await runner.publish('examples/services/filmobot.connection.json','examples/workflows/cinema-search.json');
  const admins = new Set((process.env.JARVIS_ADMIN_USER_IDS ?? '').split(',').map(id=>id.trim()).filter(Boolean));
  if ([...admins].some(id=>!/^[1-9][0-9]*$/.test(id))) throw new Error('Некорректный JARVIS_ADMIN_USER_IDS');
  const enabled = process.env.JARVIS_CINEMA_ENABLED === 'true';
  const telegram = enabled && process.env.JARVIS_CINEMA_TRANSPORT === 'telegram';
  let cinema = initialCinemaStatus(process.env.JARVIS_CINEMA_ENABLED, process.env.JARVIS_CINEMA_TRANSPORT==='telegram');
  const shutdown = new AbortController();
  const probe=new CinemaProbe(pool);
  const server = miniAppServer(runner,auth,() => pool.query('SELECT 1'),()=>cinema,new WorkflowEditor(pool),admins,new QueueJobs(pool,process.env.JARVIS_N8N_LIVE_ENABLED==='true'),telegram ? cinemaWebhookSecret(process.env) : '',probe);
  server.listen(Number(process.env.PORT ?? 8080),'0.0.0.0',() => console.log('Mini App готова'));
  const inbox=async () => {
    while (telegram && !shutdown.signal.aborted) {
      const lost=new AbortController();
      const disconnected=()=>lost.abort();
      const signal=AbortSignal.any([shutdown.signal,lost.signal]);
      let client:PoolClient|undefined;
      let owned=false;
      try {
        client=await pool.connect();
        client.on('error',disconnected);
        // One consumer per token across rolling app restarts. Closing the session releases the lock.
        const lock=await client.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS owned',
          ['cinema.inbox/'+process.env.JARVIS_BOT_TOKEN!.split(':')[0]]);
        owned=lock.rows[0].owned===true;
        if (owned) {
          await runner.cinema.setReplyRouteReady(false);
          await pollCinemaUpdates(process.env,signal,async update=>{
            if (!await probe.receive(update)) await runner.cinema.receive(update);
          },async()=>{
            await runner.cinema.setReplyRouteReady(true);
            cinema={enabled:true,canSend:true};
            console.info('Jarvis принимает ответы Filmobot через getUpdates');
          });
        } else {
          const route=await client.query('SELECT ready FROM jarvis_filmobot_routes WHERE bot=$1 AND peer=$2',
            [process.env.JARVIS_BOT_TOKEN!.split(':')[0],process.env.JARVIS_FILMOBOT_ID]);
          cinema={enabled:true,canSend:route.rows[0]?.ready===true};
        }
      } catch (error) {
        if (!shutdown.signal.aborted) {
          const message=error instanceof TelegramInboxError?error.message:'Ошибка обработки очереди ответов Filmobot.';
          cinema={enabled:true,canSend:false,checkedAt:new Date().toISOString(),message};
          console.error('Кино:',message);
          if (owned && !signal.aborted) await runner.cinema.setReplyRouteReady(false).catch(()=>{});
        }
      } finally {
        client?.removeListener('error',disconnected);
        client?.release(true);
      }
      await sleep(5000,undefined,{signal:shutdown.signal}).catch(()=>{});
    }
  };
  const receiving=inbox();
  const stop = () => { shutdown.abort(); server.close(() => { void receiving.finally(()=>pool.end()); }); };
  process.once('SIGTERM',stop);
  process.once('SIGINT',stop);
} catch (error) {
  await pool.end();
  throw error;
}
