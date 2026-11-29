import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { Accounts } from '../../src/accounts.ts';
import { miniAppServer } from '../../src/telegram/server.ts';
import { telegramAuth } from '../../src/telegram/auth.ts';
import { Runner } from '../../src/runner/engine.ts';
import { installCinema, cinemaWorkflowId } from '../../src/cinema/install.ts';
import { initialCinemaStatus } from '../../src/cinema/webhook.ts';
import { migrate } from '../../src/runner/storage.ts';
import { WorkflowEditor } from '../../src/editor.ts';
import { QueueJobs } from '../../src/n8n/jobs.ts';
import { chromium, type Page } from 'playwright-core';
import { launchData } from './init-data.ts';

test('Mini App → runner → Filmobot → квитанция в мобильном Chromium', {timeout:60000}, async t => {
  const app='http://app:8080';
  const login = (initData:string) => fetch(app+'/api/session',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({initData})});
  assert.equal((await fetch(app+'/api/runs')).status,401);
  assert.equal((await login(launchData(999))).status,403);
  assert.equal((await login(launchData(42,1))).status,401);
  assert.equal((await login(launchData().replace('fixture','wrong'))).status,401);
  const fixtureSession=await login(launchData());
  assert.equal(fixtureSession.status,200);
  const headers={authorization:'Bearer '+(await fixtureSession.json()).token};
  const card=await fetch(app+'/api/workflows/cinema.search-and-download',{headers});
  assert.equal(card.status,200);
  assert.equal((await card.json()).revision,1);

  const browser=await chromium.launch({executablePath:'/usr/bin/chromium',args:['--no-sandbox','--disable-dev-shm-usage']});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:375,height:780},isMobile:true,hasTouch:true});
  const errors:string[]=[];
  let logins=0;
  page.on('request',r=>{if(r.url().endsWith('/api/session')) logins++;});
  page.on('pageerror',err=>errors.push(err.message));
  const launch = launchData();
  await page.route('https://telegram.org/js/telegram-web-app.js',route=>route.fulfill({
    contentType:'text/javascript',body:'window.Telegram={WebApp:{initData:'+JSON.stringify(launch)+',colorScheme:"dark",ready(){},expand(){},onEvent(){},offEvent(){}}};',
  }));
  await page.goto(app);
  let reads=0;
  const now=new Date().toISOString();
  await page.route('**/api/cinema/ping',route=>route.fulfill({json:{id:'demo'}}));
  await page.route('**/api/cinema/ping/demo',route=>{
    reads++;
    return route.fulfill({json:{started:now,app:reads===1?'running':'failed',worker:'failed',expired:false,
      events:[{at:now,side:'app',message:'Проверяем DNS'},...(reads>1?[{at:now,side:'app',message:'TCP · ETIMEDOUT'}]:[])]}});
  });
  await page.getByRole('button',{name:'Проверить связь',exact:true}).click();
  await page.getByRole('log').getByText(/Проверяем DNS/).waitFor();
  await page.getByRole('log').getByText(/TCP · ETIMEDOUT/).waitFor();
  assert.ok(reads>=2);
  await page.getByRole('button',{name:'Открыть Кино'}).click();
  await page.getByRole('button',{name:'Найти фильм'}).click();
  await page.getByRole('searchbox').fill('Солярис');
  // Keep the pending screen open even when the fixture returns releases immediately.
  let resumePolling!: () => void;
  const pending = new Promise<void>(resolve => { resumePolling = resolve; });
  await page.route('**/api/runs/*', async route => {
    await pending;
    await route.continue();
  });
  await page.getByRole('button',{name:'Найти раздачи'}).click();
  try {
    const bar = page.getByRole('progressbar', {name:'Выполнение операции'});
    const position = await bar.evaluate(el => getComputedStyle(el, '::before').transform);
    await page.waitForFunction(first => {
      const el = document.querySelector('[role="progressbar"]');
      return el && getComputedStyle(el, '::before').transform !== first;
    }, position, {timeout:3000});
    await page.emulateMedia({reducedMotion:'reduce'});
    assert.equal(await bar.evaluate(el => getComputedStyle(el, '::before').animationName), 'none');
  } finally {
    resumePolling();
    await page.unroute('**/api/runs/*');
  }
  await page.getByRole('heading',{name:'Выбери раздачу'}).waitFor();
  await page.reload();
  await page.getByRole('button',{name:'Открыть Кино'}).click();
  await page.getByRole('button',{name:/Солярис/}).click();
  const choice=page.getByRole('button',{name:/Сиды/}).first();
  await choice.click();
  const receipt=page.getByTestId('receipt');
  await receipt.waitFor();
  const number=await receipt.textContent();
  assert.match(number ?? '',/^[a-f0-9-]{36}$/);
  await page.getByRole('button',{name:'Журнал запуска'}).click();
  await page.getByText('enqueueDownload · Успешно').waitFor();
  await page.getByRole('button',{name:'На главную'}).click();
  await page.getByRole('button',{name:'Открыть Кино'}).click();
  await page.getByRole('button',{name:/Солярис.*Передано/}).click();
  assert.equal(await receipt.textContent(),number);
  assert.equal(logins,1);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));
  assert.deepEqual(errors,[]);
  const stats=await (await fetch('http://filmobot:8080/fixture')).json();
  assert.equal(stats.files,1);
  assert.equal(stats.history,1);
  assert.equal(stats.requests.length,1);

  const mine=(await (await login(launchData(42))).json()).token;
  const other=(await (await login(launchData(43))).json()).token;
  const call=(path:string,token:string)=>fetch(app+path,{headers:{authorization:'Bearer '+token}});
  assert.equal((await fetch(app+'/api/cinema/ping',{method:'POST',headers:{authorization:'Bearer '+other,'content-type':'application/json'},body:'{}'})).status,403);
  assert.equal((await call('/api/cinema/ping/00000000-0000-4000-8000-000000000001',other)).status,403);
  const [run]=await (await call('/api/runs',mine)).json();
  assert.deepEqual(await (await call('/api/runs',other)).json(),[]);
  assert.equal((await call('/api/runs/'+run.id,other)).status,404);
  assert.equal((await call('/api/runs/'+run.id+'/history',other)).status,404);
  assert.equal((await call('/api/runs/'+run.id+'/history',mine)).status,200);
  assert.equal((await fetch(app+'/api/runs/'+run.id+'/actions',{method:'POST',headers:{authorization:'Bearer '+other,'content-type':'application/json'},
    body:JSON.stringify({step:'choose',event:'select',data:{value:'rutor:1'}})})).status,404);
});

async function signIn(page:Page, login:string, password:string) {
  await page.getByLabel('Логин (Telegram ID)').fill(login);
  await page.getByLabel('Пароль',{exact:true}).fill(password);
  await page.getByRole('button',{name:'Войти'}).click();
  await page.getByRole('button',{name:'Открыть Кино'}).waitFor();
}

function statusInBrowser(page:Page, path:string, body?:unknown) {
  return page.evaluate(async ({path,body}) => {
    const response=await fetch(path,body===undefined ? {} : {
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),
    });
    return response.status;
  },{path,body});
}

test('сайт и Telegram используют общий Telegram ID, личную историю и роли', {timeout:90000}, async t=>{
  const pool=new Pool({connectionString:process.env.DATABASE_URL});
  t.after(()=>pool.end());
  const runner=new Runner(pool);
  const admins=new Set(['42']);
  const accounts=new Accounts(pool,new Set(['42','43']),admins);
  const password=await accounts.bootstrap('42');
  await assert.rejects(accounts.bootstrap('42'),{status:409});
  const commit='0123456789abcdef0123456789abcdef01234567';
  const server=miniAppServer(runner,telegramAuth('1000:fixture','42,43'),accounts,async()=>{},
    ()=>({enabled:true,canSend:true}),new WorkflowEditor(pool),admins,new QueueJobs(pool,false),'',undefined,commit);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>new Promise<void>(done=>server.close(()=>done())));
  const url='http://127.0.0.1:'+(server.address() as AddressInfo).port;
  const loginResponse=await fetch(url+'/api/session',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({initData:launchData(43)})});
  assert.equal(loginResponse.status,200);
  const memberHeaders={authorization:'Bearer '+(await loginResponse.json()).token,'content-type':'application/json'};
  const created=await fetch(url+'/api/runs',{method:'POST',headers:memberHeaders,body:'{}'});
  assert.equal(created.status,201);
  const memberRun=(await created.json()).id as string;
  const submitted=await fetch(url+'/api/runs/'+memberRun+'/actions',{method:'POST',headers:memberHeaders,
    body:JSON.stringify({step:'query',event:'submit',data:{query:'История участника'}})});
  assert.equal(submitted.status,200);

  const browser=await chromium.launch({executablePath:'/usr/bin/chromium',args:['--no-sandbox','--disable-dev-shm-usage']});
  t.after(()=>browser.close());
  const owner=await browser.newPage();
  const member=await browser.newPage();
  for(const page of [owner,member]) {
    page.setDefaultTimeout(8000);
    await page.route('https://telegram.org/js/telegram-web-app.js',route=>route.fulfill({contentType:'text/javascript',body:''}));
    await page.goto(url);
    await page.getByRole('button',{name:'Войти'}).waitFor();
  }
  const legacy=await fetch(url+'/api/me',{headers:{authorization:'Jarvis-Web','x-forwarded-for':'203.0.113.115'}});
  assert.equal(legacy.status,401);
  await signIn(owner,'42',password);
  assert.equal(await owner.getByRole('button',{name:'Найти фильм'}).count(),0);
  assert.equal(await owner.getByRole('heading',{name:'Последние запуски'}).count(),0);
  const session=(await owner.context().cookies()).find(c=>c.name==='__Host-jarvis-session');
  assert.ok(session?.httpOnly && session.secure && session.sameSite==='Strict');
  assert.equal(session.name,'__Host-jarvis-session');
  assert.equal(await owner.evaluate(()=>document.cookie),'');
  const sessionHeader={cookie:session.name+'='+session.value};
  assert.equal((await fetch(url+'/api/logout',{method:'POST',
    headers:{...sessionHeader,origin:'https://other.example','content-type':'application/json'},body:'{}'})).status,403);
  assert.equal((await fetch(url+'/api/logout',{method:'POST',
    headers:{...sessionHeader,origin:url,'content-type':'text/plain'},body:'{}'})).status,415);
  assert.equal(await statusInBrowser(owner,'/api/me'),200);
  await owner.getByRole('button',{name:'Проверить связь'}).waitFor();
  await owner.getByText(commit.slice(0,12),{exact:true}).waitFor();
  await owner.getByRole('button',{name:'Редактор workflow'}).waitFor();
  await owner.getByRole('button',{name:'Пользователи'}).click();
  const row=owner.getByRole('listitem').filter({hasText:'43'});
  await row.getByRole('heading',{name:'Иван'}).waitFor();
  await owner.context().grantPermissions(['clipboard-read','clipboard-write'],{origin:url});
  await owner.bringToFront();
  await row.getByRole('button',{name:'Скопировать логин'}).click();
  await row.getByText('Логин скопирован').waitFor();
  assert.equal(await owner.evaluate(()=>navigator.clipboard.readText()),'43');
  const firstPassword='Fixture-member-password1';
  const nextPassword='Fixture-member-password2';
  async function setMemberPassword(value:string) {
    await row.getByLabel('Новый пароль').fill(value);
    const response=owner.waitForResponse(r=>r.url()===url+'/api/users/43/password' && r.request().method()==='POST');
    await row.getByRole('button',{name:'Сохранить пароль'}).click();
    assert.ok((await response).ok());
    await owner.getByText('Пароль сохранён',{exact:false}).waitFor();
  }
  await setMemberPassword(firstPassword);
  await signIn(member,'43',firstPassword);
  await member.reload();
  await member.getByRole('button',{name:'Открыть Кино'}).waitFor();
  const privilegedButtons=/Проверить связь|Редактор workflow|Пользователи/;
  assert.equal(await member.getByRole('button',{name:privilegedButtons}).count(),0);
  await member.getByRole('button',{name:'Открыть Кино'}).click();
  await member.getByRole('button',{name:/История участника/}).waitFor();
  await member.getByRole('button',{name:'Найти фильм'}).waitFor();
  assert.equal(await member.getByRole('button',{name:privilegedButtons}).count(),0);
  assert.equal(await statusInBrowser(member,'/api/runs/'+memberRun+'/history'),200);
  assert.equal(await statusInBrowser(owner,'/api/runs/'+memberRun+'/history'),404);
  for(const path of ['/api/users','/api/admin/workflows']) assert.equal(await statusInBrowser(member,path),403);
  assert.equal(await statusInBrowser(member,'/api/users/43/password',{password:nextPassword}),403);
  for(const target of ['42','999']) {
    const status=await statusInBrowser(owner,'/api/users/'+target+'/password',{password:nextPassword});
    assert.ok(status>=400 && status<500);
  }

  await setMemberPassword(nextPassword);
  assert.equal(await statusInBrowser(member,'/api/me'),401);
  assert.equal((await fetch(url+'/api/me',{headers:memberHeaders})).status,200);
  const oldLogin=await fetch(url+'/api/login',{method:'POST',headers:{origin:url,'content-type':'application/json'},
    body:JSON.stringify({login:'43',password:firstPassword})});
  assert.equal(oldLogin.status,401);
  await member.reload();
  await signIn(member,'43',nextPassword);
  const previous=(await member.context().cookies()).find(c=>c.name==='__Host-jarvis-session');
  assert.ok(previous);
  await member.getByRole('button',{name:'Выйти'}).click();
  await member.getByRole('button',{name:'Войти'}).waitFor();
  assert.equal(await statusInBrowser(member,'/api/me'),401);
  assert.equal((await fetch(url+'/api/me',{headers:{cookie:previous.name+'='+previous.value}})).status,401);
});

test('K11: HTTP не создаёт run отключённого Кино на активных v2 и v1', async t=>{
  const connectionString=process.env.DATABASE_URL;
  const admin=new Pool({connectionString});
  const schema='cinema_http_'+randomUUID().replaceAll('-','');
  await admin.query('CREATE SCHEMA '+schema);
  const pool=new Pool({connectionString,options:'-c search_path='+schema});
  t.after(async()=>{
    try {await pool.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');}
    finally {await admin.end();}
  });
  await migrate(pool);
  const env={APP_CINEMA_ENABLED:'false',APP_CINEMA_TRANSPORT:'telegram'};
  const runner=new Runner(pool,env);
  const editor=new WorkflowEditor(pool,runner.native.registry);
  const {revision:native}=await installCinema(pool,runner.native.registry,true);
  const statuses=initialCinemaStatus(env.APP_CINEMA_ENABLED,true);
  const admins=new Set(['42']);
  const auth=telegramAuth('1000:fixture','42');
  const accounts=new Accounts(pool,auth.allowed,admins);
  const server=miniAppServer(runner,auth,accounts,async()=>{},()=>statuses,editor,admins,new QueueJobs(pool,false));
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>new Promise<void>(done=>server.close(()=>done())));
  const origin='http://127.0.0.1:'+(server.address() as AddressInfo).port;
  const login=await fetch(origin+'/api/session',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({initData:launchData()})});
  assert.equal(login.status,200);
  const headers={authorization:'Bearer '+(await login.json()).token,'content-type':'application/json'};
  const catalog='/api/workflows/'+cinemaWorkflowId;
  for (const revision of [native,1]) {
    if (revision===1) await editor.changePublication(cinemaWorkflowId,'42','publish',{revision,publishedRevision:native});
    assert.equal((await (await fetch(origin+catalog,{headers})).json()).revision,revision);
    for (const [path,data] of [['/api/runs',{}],[catalog+'/runs',{requestId:randomUUID()}]] as const) {
      const response=await fetch(origin+path,{method:'POST',headers,body:JSON.stringify(data)});
      assert.equal(response.status,503);
      assert.match((await response.json()).error,/Кино выключено/);
      assert.equal((await pool.query('SELECT id FROM jarvis_runs')).rowCount,0);
      assert.equal(await runner.tick(),false);
    }
  }
});
