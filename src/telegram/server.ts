import { ConnectionResolver } from '../config/connections.ts';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { CinemaDisabled, InvalidAction, Runner, RunNotFound, WorkflowNotPublished } from '../runner/engine.ts';
import { Accounts, WEB_SESSION_SECONDS } from '../accounts.ts';
import { HttpError, telegramAuth } from './auth.ts';
import type { WorkflowEditor } from '../editor.ts';
import type { QueueJobs } from '../n8n/jobs.ts';
import { checkSecret, receiptPath, type CinemaStatus } from '../cinema/webhook.ts';
import type { CinemaProbe } from '../cinema/probe.ts';
import { NativeInvalidAction } from '../runner/native-runtime.ts';
import { WorkflowCompileError } from '../config/workflow-v2.ts';

const cinema = 'cinema.search-and-download';
const assets = new Map<string, [string, string]>([
  ['/', ['web/index.html','text/html; charset=utf-8']],
  ['/account.js', ['web/account.js','text/javascript']],
  ['/app.js', ['web/app.js','text/javascript']],
  ['/editor.js', ['web/editor.js','text/javascript']],
  ['/native-editor.js', ['web/native-editor.js','text/javascript']],
  ['/workflow-run.js', ['web/workflow-run.js','text/javascript']],
  ['/editor.css', ['web/editor.css','text/css']],
  ['/style.css', ['web/style.css','text/css']],
  ['/robot.jpg', ['web/assets/jarvis-robot-640x360.jpg','image/jpeg']],
  ['/react.js', ['node_modules/react/umd/react.production.min.js','text/javascript']],
  ['/react-dom.js', ['node_modules/react-dom/umd/react-dom.production.min.js','text/javascript']],
  ['/htm.js', ['node_modules/htm/dist/htm.module.js','text/javascript']],
]);

async function body(req: IncomingMessage, limit = 16384) {
  if (req.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') throw new HttpError(415,'Ожидается JSON');
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > limit) throw new HttpError(413,'Слишком большой запрос');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown; }
  catch { throw new HttpError(400,'Некорректный JSON'); }
}
function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, {'Content-Type':'application/json; charset=utf-8'}).end(JSON.stringify(data));
}

const cookieName='__Host-jarvis-session';

function webCookie(req:IncomingMessage) {
  const values=(req.headers.cookie??'').split(';').map(value=>value.trim()).filter(value=>value.startsWith(cookieName+'='));
  return values.length===1 ? values[0]!.slice(cookieName.length+1) : '';
}

function sessionCookie(res:ServerResponse, token:string, seconds:number) {
  res.setHeader('Set-Cookie',cookieName+'='+token+'; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age='+seconds);
}

function checkBrowserWrite(req:IncomingMessage) {
  const origin=URL.parse(req.headers.origin??'');
  const configured=process.env.APP_PUBLIC_URL;
  if (!origin || !['http:','https:'].includes(origin.protocol) || origin.origin!==req.headers.origin ||
      origin.host!==req.headers.host?.toLowerCase() || (configured && origin.origin!==URL.parse(configured)?.origin))
    throw new HttpError(403,'Откройте Jarvis на его основном адресе.');
  if (req.headers['content-type']?.split(';')[0]?.trim()!=='application/json')
    throw new HttpError(415,'Ожидается JSON');
}

export function miniAppServer(runner: Runner, auth: ReturnType<typeof telegramAuth>, accounts: Accounts, healthy: () => Promise<unknown>, cinemaStatus: ()=>CinemaStatus, editor: WorkflowEditor, admins: ReadonlySet<string>, jobs:QueueJobs, receiptSecret = '',probe?:CinemaProbe, buildCommit: string | null = null) {
  const connections = new ConnectionResolver();
  const action = z.object({ step:z.string().min(1), stepId:z.string().uuid().optional(), event:z.enum(['submit','select','cancel']), data:z.record(z.unknown()).default({}) }).strict();
  const startRequest = z.object({requestId:z.string().uuid()}).strict();
  const runPage = z.object({
    workflow:z.string().regex(/^[A-Za-z][\w.-]*$/).max(100).nullable(),
    limit:z.coerce.number().int().min(1).max(100).default(20),
    after:z.string().uuid().nullable(),
  });
  return createServer(async (req,res) => {
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self' https://telegram.org; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-src https://web.telegram.org https://telegram.org; frame-ancestors 'self' https://web.telegram.org https://*.telegram.org https://telegram.org https://t.me");
    try {
      const path = req.url?.split('?')[0] ?? '';
      const asset = assets.get(path);
      if (req.method === 'GET' && asset) {
        const bytes = await readFile(asset[0]);
        res.writeHead(200,{'Content-Type':asset[1]}).end(bytes);
        return;
      }
      if (path === '/health' && req.method === 'GET') { await healthy(); return json(res,200,{ok:true}); }
      if (receiptSecret && path===receiptPath && req.method==='POST') {
        if (!checkSecret(receiptSecret,req.headers['x-telegram-bot-api-secret-token'])) throw new HttpError(403,'Доступ запрещён.');
        const update=await body(req,1024*1024);
        await runner.receiveCinemaUpdate(update,probe);
        return json(res,200,{ok:true});
      }
      if (path === '/api/session' && req.method === 'POST') {
        const {initData} = z.object({initData:z.string()}).strict().parse(await body(req));
        const {token,actor,displayName}=auth.login(initData);
        await accounts.ensureTelegram(actor,displayName);
        return json(res,200,{token});
      }
      if (path==='/api/login' && req.method==='POST') {
        checkBrowserWrite(req);
        const input=z.object({login:z.string().min(1).max(64),password:z.string().min(1).max(256)}).strict().parse(await body(req,4096));
        const token=await accounts.passwordLogin(input.login,input.password);
        sessionCookie(res,token,WEB_SESSION_SECONDS);
        return json(res,200,{ok:true});
      }
      if (path==='/api/logout' && req.method==='POST') {
        checkBrowserWrite(req);
        await accounts.logout(webCookie(req));
        sessionCookie(res,'',0);
        return json(res,200,{ok:true});
      }
      if (!path.startsWith('/api/')) throw new HttpError(404,'Страница не найдена');
      const bearer=req.headers.authorization;
      if (bearer===undefined && req.method!=='GET') checkBrowserWrite(req);
      const actor=bearer!==undefined?auth.actor(bearer):await accounts.webActor(webCookie(req));
      const canEdit=admins.has(actor);
      if (path==='/api/me' && req.method==='GET') {
        if (bearer!==undefined) await accounts.ensureTelegram(actor);
        return json(res,200,{telegramUserId:actor,role:canEdit?'admin':'user',canEdit,
          ...(canEdit ? {buildCommit} : {reason:admins.size?'user_not_admin':'admins_not_configured'})});
      }
      if (path==='/api/credentials' || path==='/api/connections') {
        if (!canEdit) throw new HttpError(403,'Доступно только администратору Jarvis.');
        if (req.method==='GET') return json(res,200,path==='/api/credentials' ? connections.catalog() : connections.list());
      }
      const adminRoutes=['/api/users','/api/cinema/ping','/api/admin','/api/block-types','/api/capabilities','/api/provider-definitions'];
      if (path==='/api/block-types' || path==='/api/capabilities' || path==='/api/provider-definitions') {
        if (!canEdit) throw new HttpError(403,'Доступно только администратору Jarvis.');
        if (req.method==='GET') {
          const registry=runner.native.registry;
          if (path==='/api/block-types') return json(res,200,registry.blocks());
          if (path==='/api/provider-definitions') return json(res,200,registry.operations());
          return json(res,200,[...new Set([...registry.blocks(),...registry.operations()].flatMap(entry=>entry.capabilities))].sort());
        }
      }
      if (!canEdit && adminRoutes.some(prefix=>path===prefix || path.startsWith(prefix+'/')))
        throw new HttpError(403,'Доступно только администратору Jarvis.');
      if (path==='/api/users' && req.method==='GET') return json(res,200,await accounts.list());
      const passwordRoute=/^\/api\/users\/([1-9][0-9]*)\/password$/.exec(path);
      if (passwordRoute && req.method==='POST') {
        const {password}=z.object({password:z.string().min(12).max(128)}).strict().parse(await body(req,2048));
        await accounts.setPassword(passwordRoute[1]!,password);
        return json(res,200,{ok:true});
      }
      if(probe && path==='/api/cinema/ping' && req.method==='POST') {
        z.object({}).strict().parse(await body(req));
        const id=await probe.start(actor);
        if(!id)throw new HttpError(429,'Проверка связи уже выполняется. Повторите чуть позже.');
        return json(res,202,{id});
      }
      if(probe && path.startsWith('/api/cinema/ping/') && req.method==='GET') {
        const id=path.slice('/api/cinema/ping/'.length);
        const report=z.string().uuid().safeParse(id).success && await probe.view(actor,id);
        if(!report)throw new HttpError(404,'Проверка не найдена.');
        return json(res,200,report);
      }
      if (path==='/api/workflows' && req.method==='GET') return json(res,200,await editor.published());
      const familyWorkflow=/^\/api\/workflows\/([A-Za-z][\w.-]*)(\/runs)?$/.exec(path);
      if (familyWorkflow) {
        const workflow=familyWorkflow[1]!;
        if (!familyWorkflow[2] && req.method==='GET') return json(res,200,await editor.published(workflow));
        if (familyWorkflow[2] && req.method==='POST') {
          const {requestId}=startRequest.parse(await body(req));
          if (workflow===cinema) {
            const status=cinemaStatus();
            if (!status.enabled) throw new HttpError(503,status.message ?? 'Поиск выключен.');
          }
          const id=await runner.startPublished(workflow,actor,requestId);
          return json(res,201,await runner.view(id,actor));
        }
      }
      if (path === '/api/admin/workflows' || path.startsWith('/api/admin/workflows/') || path.startsWith('/api/workflows/')) {
        if (!canEdit) throw new HttpError(403,'Доступно только администратору Jarvis.');
        const adminPath=path.replace(/^\/api\/workflows\//,'/api/admin/workflows/');
        if (adminPath==='/api/admin/workflows') {
          if (req.method==='GET') return json(res,200,await editor.list());
          if (req.method==='POST') return json(res,201,await editor.create(await body(req,524288)));
        }
        if (adminPath==='/api/admin/workflows/import-n8n' && req.method==='POST')
          return json(res,200,{...await editor.import(await body(req,524288)),liveEnabled:jobs.liveEnabled});
        const queueRun=/^\/api\/admin\/workflows\/(n8n\.[\w-]+)\/runs\/([\w-]+)$/.exec(adminPath);
        if (queueRun && req.method==='GET' && z.string().uuid().safeParse(queueRun[2]).success)
          return json(res,200,await jobs.view(queueRun[1]!,actor,queueRun[2]!));
        const match=/^\/api\/admin\/workflows\/([A-Za-z][\w.-]*)(?:\/(draft|validate|publish|unpublish|discard|revisions|test-runs|run))?(?:\/([1-9]\d{0,8}))?$/.exec(adminPath);
        if (match && (!match[3] || match[2]==='revisions')) {
          const workflow=match[1]!;
          const op=match[2];
          const revision=match[3];
          if (req.method==='GET') {
            if (!op || op==='draft') return json(res,200,{...await editor.read(workflow),liveEnabled:jobs.liveEnabled});
            if (op==='revisions') return json(res,200,await editor.revisions(workflow,revision ? Number(revision) : undefined));
          }
          if (!op && req.method==='PATCH') return json(res,200,await editor.update(workflow,await body(req)));
          if (op==='test-runs' && req.method==='POST') {
            const input=z.object({graph:z.unknown().optional(),fixtures:z.record(z.object({
              port:z.string(),value:z.record(z.unknown()),
            }).strict()).default({}),choices:z.record(z.array(z.object({
              value:z.string().min(1),label:z.string().min(1),details:z.record(z.unknown()).optional(),
            }).strict().transform(({value,label,details})=>({value,label,...(details && {details})}))).max(100)).default({})})
              .strict().parse(await body(req,524288));
            const draft=await editor.read(workflow);
            const graph=input.graph ?? draft.graph;
            if (draft.graph.schemaVersion!=='jarvis.workflow/v2' ||
                !z.object({id:z.literal(workflow),schemaVersion:z.literal('jarvis.workflow/v2')}).safeParse(graph).success)
              throw new HttpError(400,'Выберите нативный граф с совпадающим ID.');
            const id=await runner.native.startTest(graph,actor,input.fixtures,input.choices);
            return json(res,201,await runner.view(id,actor));
          }
          if (op==='run' && req.method==='POST') return json(res,202,await jobs.start(workflow,actor,await body(req)));
          if (op==='validate' && req.method==='POST') return json(res,200,await editor.validate(workflow,await body(req,524288)));
          if (op==='unpublish' && req.method==='POST') return json(res,200,await editor.changePublication(workflow,actor,'unpublish',await body(req)));
          if (op==='draft' && (req.method==='POST' || req.method==='PUT'))
            return json(res,200,{...await editor.write(workflow,op,await body(req,524288),actor),liveEnabled:jobs.liveEnabled});
          if ((op==='publish' || op==='discard') && req.method==='POST') {
            const input=await body(req);
            const activateRevision=op==='publish' && typeof input==='object' && input!==null && 'publishedRevision' in input &&
              !('version' in input);
            const saved=activateRevision ? await editor.changePublication(workflow,actor,'publish',input)
              : await editor.write(workflow,op,input,actor);
            return json(res,200,{...saved,liveEnabled:jobs.liveEnabled});
          }
        }
        throw new HttpError(404,'Маршрут редактора не найден.');
      }
      if (path === '/api/cinema' && req.method === 'GET') return json(res,200,cinemaStatus());
      if (path === '/api/runs') {
        if (req.method === 'GET') {
          const query=new URL(req.url ?? path,'http://jarvis').searchParams;
          if (!query.size) return json(res,200,await runner.recent(actor,cinema));
          const page=runPage.parse({workflow:query.get('workflow'), limit:query.get('limit') ?? undefined, after:query.get('after')});
          return json(res,200,await runner.listRuns(actor,page.workflow,page.limit,page.after));
        }
        if (req.method === 'POST') {
          const status=cinemaStatus();
          if (!status.enabled) throw new HttpError(503,status.message ?? 'Поиск выключен.');
          z.object({}).strict().parse(await body(req));
          const id = await runner.startPublished(cinema,actor);
          return json(res,201,await runner.view(id,actor));
        }
      }
      const route = /^\/api\/runs\/([^/]+)(\/actions|\/history)?$/.exec(path);
      if (route && z.string().uuid().safeParse(route[1]).success) {
        const id = route[1]!;
        if (!route[2] && req.method === 'GET') return json(res,200,await runner.view(id,actor));
        if (route[2] === '/history' && req.method === 'GET') return json(res,200,await runner.history(id,actor));
        if (route[2] === '/actions' && req.method === 'POST') {
          const input = action.parse(await body(req));
          const format=await runner.cinemaRunFormat(id,actor);
          if (format) {
            const status=cinemaStatus();
            if (input.event!=='cancel' && (!status.enabled || input.event==='select' && !status.canSend))
              throw new HttpError(503,status.message ?? 'Передача в Filmobot недоступна.');
            if (format==='legacy' && input.step==='query' && input.event==='submit') {
              const current=await runner.submitCinemaQuery(id,actor,input.data);
              return json(res,200,await runner.view(current,actor));
            }
          }
          await runner.act(id,actor,input.step,input.event,input.data,input.stepId);
          return json(res,200,await runner.view(id,actor));
        }
      }
      throw new HttpError(404,'Страница не найдена');
    } catch (error) {
      if (error instanceof HttpError) return json(res,error.status,{error:error.message});
      if (error instanceof CinemaDisabled) return json(res,503,{error:error.message});
      if (error instanceof RunNotFound || error instanceof WorkflowNotPublished) return json(res,404,{error:error.message});
      if (error instanceof WorkflowCompileError) return json(res,422,{error:error.message,
        nodeId:error.nodeId,port:error.port,field:error.field});
      if (error instanceof NativeInvalidAction) return json(res,400,{error:error.message});
      if (error instanceof InvalidAction || error instanceof z.ZodError) return json(res,400,{error:'Проверьте введённые данные.'});
      console.error('Ошибка запроса Mini App', {method:req.method, type:error instanceof Error ? error.name : 'unknown'});
      json(res,500,{error:'Jarvis временно недоступен. Попробуйте ещё раз.'});
    }
  });
}
