import { ConnectionResolver } from './config/connections.ts';
import { readFile } from 'node:fs/promises';
import { Pool, type PoolClient } from 'pg';
import { Accounts, configuredAdmins } from './accounts.ts';
import { CinemaProbe } from './cinema/probe.ts';
import { installCinema } from './cinema/install.ts';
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
const auth = telegramAuth(process.env.APP_TELEGRAM_BOT_TOKEN ?? '',process.env.APP_TELEGRAM_ALLOWED_USER_IDS ?? '');
const pool = new Pool({connectionString:process.env.DATABASE_URL});
pool.on('error', () => console.error('Потеряно соединение с PostgreSQL'));
try {
  await migrate(pool);
  const runner = new Runner(pool);
  const telegram = process.env.APP_CINEMA_TRANSPORT === 'telegram';
  await installCinema(pool,runner.native.registry,telegram);
  const admins=configuredAdmins(process.env);
  const accounts=new Accounts(pool,auth.allowed,admins);
  await accounts.synchronizeRoles();
  const enabled = process.env.APP_CINEMA_ENABLED === 'true';
  let cinema = initialCinemaStatus(process.env.APP_CINEMA_ENABLED, telegram);
  const shutdown = new AbortController();
  const probe=new CinemaProbe(pool);
  // The file is baked into the app image. Development runs may have no build metadata.
  const revisionFile = await readFile(new URL('../REVISION', import.meta.url), 'utf8')
    .catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return ''; throw error; });
  const revision = revisionFile.trim();
  const buildCommit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision) ? revision : null;
  const server = miniAppServer(runner,auth,accounts,() => pool.query('SELECT 1'),()=>cinema,new WorkflowEditor(pool,runner.native.registry),admins,new QueueJobs(pool,process.env.APP_N8N_LIVE_ENABLED==='true'),telegram ? cinemaWebhookSecret(process.env) : '',probe,buildCommit);
  server.listen(Number(process.env.PORT ?? 8080),'0.0.0.0',() => console.log('Mini App готова'));
  const connections=new ConnectionResolver();
  const inbox=async () => {
    while (telegram && (enabled || connections.telegram()) && !shutdown.signal.aborted) {
      const lost=new AbortController();
      const disconnected=()=>lost.abort();
      const signal=AbortSignal.any([shutdown.signal,lost.signal]);
      let client:PoolClient|undefined;
      let owned=false;
      try {
        const connection=connections.telegram();
        if (!connection) throw new TelegramInboxError('Проверьте токен Jarvis и числовой ID Filmobot.');
        const bot=connection.token.split(':')[0];
        client=await pool.connect();
        client.on('error',disconnected);
        // One consumer per token across rolling app restarts. Closing the session releases the lock.
        const lock=await client.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS owned',
          ['cinema.inbox/'+bot]);
        owned=lock.rows[0].owned===true;
        if (owned) {
          await runner.cinema.setReplyRouteReady(false);
          await pollCinemaUpdates(process.env,signal,async update=>{
            await runner.receiveCinemaUpdate(update,probe);
          },async()=>{
            await runner.cinema.setReplyRouteReady(true);
            if (enabled) cinema={enabled:true,canSend:true};
            console.info('Jarvis принимает ответы Filmobot через getUpdates');
          });
        } else if (enabled) {
          const route=await client.query('SELECT ready FROM jarvis_filmobot_routes WHERE bot=$1 AND peer=$2',
            [bot,connection.peer]);
          cinema={enabled:true,canSend:route.rows[0]?.ready===true};
        }
      } catch (error) {
        if (!shutdown.signal.aborted) {
          const message=error instanceof TelegramInboxError?error.message:'Ошибка обработки очереди ответов Filmobot.';
          if (enabled) cinema={enabled:true,canSend:false,checkedAt:new Date().toISOString(),message};
          console.error('Кино:',message);
        }
      } finally {
        if (owned && !lost.signal.aborted) await runner.cinema.setReplyRouteReady(false).catch(()=>{});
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
