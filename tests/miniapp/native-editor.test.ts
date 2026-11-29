import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium, type Page } from 'playwright-core';
import { launchData } from './init-data.ts';

const app='http://app:8080';
const id='fixture.branch';

test('семейный каталог публикует нативный граф и сохраняет версии начатых запусков', {timeout:90000}, async t=>{
  const browser=await chromium.launch({executablePath:'/usr/bin/chromium',args:['--no-sandbox','--disable-dev-shm-usage','--unsafely-treat-insecure-origin-as-secure='+app]});
  t.after(()=>browser.close());

  async function pageFor(actor:number) {
    const page=await browser.newPage({viewport:{width:390,height:830},isMobile:true,hasTouch:true});
    page.setDefaultTimeout(12000);
    page.on('dialog',dialog=>dialog.accept());
    await page.route('https://telegram.org/js/telegram-web-app.js',route=>route.fulfill({
      contentType:'text/javascript',
      body:'window.Telegram={WebApp:{initData:'+JSON.stringify(launchData(actor))+',ready(){},expand(){},onEvent(){},offEvent(){}}};',
    }));
    await page.goto(app);
    await page.getByRole('button',{name:'Открыть Кино'}).waitFor();
    return page;
  }

  const [admin,member]=await Promise.all([pageFor(42),pageFor(43)]);
  await admin.getByRole('button',{name:'Редактор workflow'}).click();
  await admin.getByRole('button',{name:'Создать workflow',exact:true}).click();
  await admin.getByLabel('ID workflow').fill(id);
  await admin.getByLabel('Название нового workflow').fill('Развилка поиска');
  await admin.getByLabel('Описание нового workflow').fill('Проверяем сохранённую версию');
  await admin.getByRole('button',{name:'Создать черновик'}).click();
  await admin.getByText('Черновик',{exact:true}).waitFor();
  assert.equal(await member.getByRole('button',{name:'Запустить Развилка поиска'}).count(),0);

  const memberStatus=await member.evaluate(async ()=>{
    const cached=JSON.parse(sessionStorage.getItem('jarvis.session')!);
    const headers={authorization:'Bearer '+cached.token};
    const paths=['/api/block-types','/api/capabilities','/api/admin/workflows/'+"fixture.branch"+'/test-runs'];
    return Promise.all(paths.map(path=>fetch(path,{headers}).then(r=>r.status)));
  });
  assert.deepEqual(memberStatus,[403,403,403]);

  await admin.getByText('Файл, триггеры и версии',{exact:true}).click();
  await admin.getByLabel('Загрузить JSON workflow').setInputFiles({
    name:'branching-v2.json',mimeType:'application/json',buffer:await readFile('examples/workflows/branching-v2.json'),
  });
  await admin.getByLabel('Выбранный узел').selectOption('route');
  const step=async (port:string)=>{
    await admin.getByRole('button',{name:'Запустить пробу'}).click();
    await admin.getByLabel('Название',{exact:true}).fill('Архив');
    await admin.getByRole('button',{name:'Продолжить',exact:true}).click();
    await admin.getByRole('heading',{name:'Ветка выбрана'}).waitFor();
    await admin.getByRole('list',{name:'Журнал узлов'}).getByText(new RegExp('route · '+port+' ·')).waitFor();
  };
  await step('archive');
  await admin.getByRole('button',{name:'Сохранить черновик'}).click();
  await admin.getByText('Черновик сохранён.',{exact:true}).waitFor();
  await admin.getByRole('button',{name:'Опубликовать',exact:true}).click();
  await admin.getByText('Опубликована версия 1.',{exact:true}).waitFor();
  await admin.getByText('Опубликован',{exact:true}).waitFor();

  await member.reload();
  const startButton=member.getByRole('button',{name:'Запустить Развилка поиска'});
  await startButton.click();
  await member.getByLabel('Название',{exact:true}).waitFor();
  await member.getByRole('button',{name:'К запускам',exact:true}).click();

  await admin.getByLabel('Выбранный узел').selectOption('route');
  await admin.getByLabel('Значение ветки archive').fill('Другой вариант');
  await step('default');
  await admin.getByRole('button',{name:'Опубликовать',exact:true}).click();
  await admin.getByText('Опубликована версия 2.',{exact:true}).waitFor();

  await member.getByRole('button',{name:/Развилка поиска Версия 1/}).click();
  await member.getByLabel('Название',{exact:true}).fill('Архив');
  await member.getByRole('button',{name:'Продолжить',exact:true}).click();
  await member.getByRole('heading',{name:'Ветка выбрана'}).waitFor();
  await member.getByRole('button',{name:'Журнал запуска'}).click();
  await member.getByRole('list',{name:'Журнал узлов'}).getByText(/route · archive ·/).waitFor();

  // The administrator is also an independent family actor.
  await admin.getByRole('button',{name:'На главную',exact:true}).click();
  await admin.getByRole('button',{name:'Запустить Развилка поиска'}).click();
  await admin.getByLabel('Название',{exact:true}).fill('Архив');
  await admin.getByRole('button',{name:'Продолжить',exact:true}).click();
  await admin.getByRole('heading',{name:'Ветка выбрана'}).waitFor();
  await admin.getByRole('button',{name:'Журнал запуска'}).click();
  await admin.getByRole('list',{name:'Журнал узлов'}).getByText(/route · default ·/).waitFor();

  await admin.getByRole('button',{name:'На главную',exact:true}).click();
  await admin.getByRole('button',{name:'Редактор workflow'}).click();
  await admin.getByRole('combobox',{name:'Workflow',exact:true}).selectOption(id);
  await admin.getByText('Файл, триггеры и версии',{exact:true}).click();
  await admin.getByRole('button',{name:'Снять с публикации'}).click();
  await admin.getByText('Не опубликован',{exact:true}).waitFor();

  await member.getByRole('button',{name:'На главную',exact:true}).click();
  await member.getByRole('button',{name:'Открыть Кино'}).waitFor();
  assert.equal(await startButton.count(),0);
  await member.getByRole('button',{name:'Мои запуски'}).click();
  await member.getByRole('button',{name:/Развилка поиска Версия 1/}).click();
  await member.getByRole('heading',{name:'Ветка выбрана'}).waitFor();
});

test('редактор Кино публикует переход для той же пустой выдачи и показывает другой trace', {timeout:90000}, async t=>{
  const workflow='cinema.search-and-download';
  const endpoint=app+'/api/admin/workflows/'+workflow;
  const login=await fetch(app+'/api/session',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({initData:launchData()})});
  assert.equal(login.status,200);
  const headers={authorization:'Bearer '+(await login.json()).token,'content-type':'application/json'};
  const initial=await (await fetch(endpoint,{headers})).json();
  if (initial.hasDraft) {
    const discard=await fetch(endpoint+'/discard',{method:'POST',headers,
      body:JSON.stringify({revision:initial.revision,version:initial.version})});
    assert.equal(discard.status,200);
  }
  const browser=await chromium.launch({executablePath:'/usr/bin/chromium',
    args:['--no-sandbox','--disable-dev-shm-usage','--unsafely-treat-insecure-origin-as-secure='+app]});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  page.setDefaultTimeout(12000);
  await page.route('https://telegram.org/js/telegram-web-app.js',route=>route.fulfill({
    contentType:'text/javascript',
    body:'window.Telegram={WebApp:{initData:'+JSON.stringify(launchData())+',ready(){},expand(){},onEvent(){},offEvent(){}}};',
  }));
  await page.goto(app);
  await page.getByRole('button',{name:'Редактор workflow'}).click();
  const selector=page.getByLabel('Workflow',{exact:true});
  if (await selector.count()) await selector.selectOption(workflow);
  if (initial.publishedRevision!==2) {
    const legacy=page.getByText('Файл и версии',{exact:true});
    const native=page.getByText('Файл, триггеры и версии',{exact:true});
    await legacy.or(native).waitFor();
    if (await legacy.count()) await legacy.click();
    else await native.click();
    await page.getByRole('button',{name:'Активировать версию 2',exact:true}).click();
  }

  const openProbe=page.getByRole('button',{name:'Запустить пробу'});
  await openProbe.waitFor();
  await page.getByText('Подставные ответы',{exact:true}).click();
  const fixtures={
    search:{port:'empty',value:{}},
    'fallback-mode':{port:'status',value:{value:true}},
    'remote-search':{port:'queued',value:{correlationId:'124384eb-384b-4adb-9593-78b2f221f314',status:'queued'}},
    'wait-search':{port:'empty',value:{}},
  };
  await page.getByLabel('Выходы операций (JSON)').fill(JSON.stringify(fixtures));
  await page.getByRole('button',{name:'Применить JSON',exact:true}).click();
  const probe=async()=>{
    await openProbe.click();
    await page.getByLabel('Название фильма',{exact:true}).fill('Пустой fixture');
    await page.getByRole('button',{name:'Продолжить',exact:true}).click();
    await page.getByRole('heading',{name:'Ничего не найдено',exact:true}).waitFor();
    const trace=page.getByRole('list',{name:'Журнал узлов'});
    await trace.getByText(/search · empty ·/).first().waitFor();
    return trace;
  };
  assert.equal(await (await probe()).getByText(/remote-search ·/).count(),0);
  await page.getByLabel('Выбранный узел').selectOption('search');
  await page.getByLabel('empty',{exact:true}).selectOption('fallback-mode');
  const trace=await probe();
  await trace.getByText(/remote-search · queued ·/).waitFor();
  await trace.getByText(/wait-search · empty ·/).waitFor();
  await page.getByRole('button',{name:'Опубликовать',exact:true}).click();
  await page.getByText(/Опубликована версия \d+\./).waitFor();
  const active=await (await fetch(app+'/api/workflows/'+workflow,{headers})).json();
  assert.ok(active.revision>2);
  await page.getByRole('button',{name:'На главную',exact:true}).click();
  await page.getByRole('button',{name:'Открыть Кино',exact:true}).click();
  await page.getByRole('button',{name:'Найти фильм',exact:true}).click();
  await page.getByRole('searchbox',{name:'Название фильма'}).waitFor();
  await page.getByText('Версия '+active.revision,{exact:true}).waitFor();
});

test('Кино публикует правку черновика после отката, а устаревшая вкладка получает 409', {timeout:90000}, async t=>{
  const workflow='cinema.search-and-download';
  const endpoint=app+'/api/admin/workflows/'+workflow;
  const login=await fetch(app+'/api/session',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({initData:launchData()})});
  assert.equal(login.status,200);
  const headers={authorization:'Bearer '+(await login.json()).token};
  const read=async (path='')=>{
    const response=await fetch(endpoint+path,{headers});
    assert.equal(response.status,200);
    return response.json();
  };
  const newest=await read();
  const olderRevision=2;
  assert.ok(newest.publishedRevision>olderRevision);
  const previous=await read('/revisions/'+olderRevision);
  const newer=await read('/revisions/'+newest.publishedRevision);
  assert.equal(previous.graph.schemaVersion,'jarvis.workflow/v2');
  assert.equal(newer.graph.schemaVersion,'jarvis.workflow/v2');
  assert.notDeepEqual(previous.graph.edges,newer.graph.edges);

  const browser=await chromium.launch({executablePath:'/usr/bin/chromium',args:[
    '--no-sandbox','--disable-dev-shm-usage','--unsafely-treat-insecure-origin-as-secure='+app,
  ]});
  t.after(()=>browser.close());
  async function setup() {
    const page=await browser.newPage();
    page.setDefaultTimeout(12000);
    await page.route('https://telegram.org/js/telegram-web-app.js',route=>route.fulfill({
      contentType:'text/javascript',
      body:'window.Telegram={WebApp:{initData:'+JSON.stringify(launchData())+',ready(){},expand(){},onEvent(){},offEvent(){}}};',
    }));
    await page.goto(app);
    await open(page);
    return page;
  }
  async function open(page:Page) {
    await page.getByRole('button',{name:'Редактор workflow'}).click();
    await page.getByRole('combobox',{name:'Workflow',exact:true}).selectOption(workflow);
    await page.getByLabel('Название workflow',{exact:true}).waitFor();
  }
  const page=await setup();
  await page.getByText('Файл, триггеры и версии',{exact:true}).click();
  await page.getByRole('button',{name:'Активировать версию '+olderRevision,exact:true}).click();
  await page.getByText('Активна версия '+olderRevision,{exact:false}).waitFor();
  const stale=await setup();

  const title='Кино после отката';
  await page.getByLabel('Название workflow',{exact:true}).fill(title);
  await stale.getByLabel('Название workflow',{exact:true}).fill('Правка из старой вкладки');
  await page.getByRole('button',{name:'Сохранить черновик',exact:true}).click();
  await page.getByText('Черновик сохранён.',{exact:true}).waitFor();
  const staleResponse=stale.waitForResponse(response=>
    response.url()===endpoint+'/draft' && response.request().method()==='PUT');
  await stale.getByRole('button',{name:'Сохранить черновик',exact:true}).click();
  assert.equal((await staleResponse).status(),409);

  await page.reload();
  await open(page);
  assert.equal(await page.getByLabel('Название workflow',{exact:true}).inputValue(),title);
  const draft=await read();
  assert.equal(draft.graph.title,title);
  assert.equal(draft.base,olderRevision);
  const publication=page.waitForResponse(response=>
    response.url()===endpoint+'/publish' && response.request().method()==='POST');
  await page.getByRole('button',{name:'Опубликовать',exact:true}).click();
  const result=await publication;
  assert.equal(result.status(),200,await result.text());
  const published=await read();
  assert.equal(published.publishedRevision,newest.publishedRevision+1);
  assert.equal(published.graph.title,title);
  assert.deepEqual(published.graph.edges,previous.graph.edges);
  assert.equal(published.hasDraft,false);
});
