import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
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
