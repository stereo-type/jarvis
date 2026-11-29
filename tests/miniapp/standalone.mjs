import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';

const origin = 'http://localhost:8080';
assert.equal((await fetch(origin + '/health')).status,200);
assert.match(await (await fetch(origin + '/')).text(), /Jarvis · Кино/);
const robot = await fetch(origin + '/robot.jpg');
assert.equal(robot.status, 200);
assert.equal(robot.headers.get('content-type'), 'image/jpeg');
assert.equal(Buffer.from(await robot.arrayBuffer()).subarray(0, 3).toString('hex'), 'ffd8ff');
const entries = new URLSearchParams({ auth_date: String(Math.floor(Date.now()/1000)), user: '{"id":42}' });
const check = [...entries].map(([k,v])=>k+'='+v).join('\n');
const key = createHmac('sha256','WebAppData').update(process.env.APP_TELEGRAM_BOT_TOKEN).digest();
entries.set('hash',createHmac('sha256',key).update(check).digest('hex'));
const session=await fetch(origin+'/api/session',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({initData:entries.toString()})});
assert.equal(session.status,200);
const headers={authorization:'Bearer '+(await session.json()).token,'content-type':'application/json'};
assert.deepEqual(await (await fetch(origin+'/api/me',{headers})).json(),{telegramUserId:'42',role:'user',canEdit:false,reason:'user_not_admin'});
const cinema=await (await fetch(origin+'/api/cinema',{headers})).json();
assert.equal(cinema.enabled,true);
assert.equal(cinema.canSend,false);
assert.deepEqual(await (await fetch(origin+'/api/runs',{headers})).json(),[]);
const created=await fetch(origin+'/api/runs',{method:'POST',headers,body:'{}'});
assert.equal(created.status,201);
const cinemaRun=await created.json();
assert.equal(cinemaRun.type,'ui.form');
assert.equal(cinemaRun.revision,2);
console.log('Автономный Jarvis: поиск доступен до подключения Filmobot.');

// Capture fixture credentials in memory so CI never prints command output or cookie values.
const cli = action => spawnSync(process.execPath,['src/admin-user.ts',action],{encoding:'utf8'});
const initial = cli('create');
assert.equal(initial.status,0);
const match = /^Логин: (\d+)\nПароль: ([a-zA-Z0-9_-]+)\n$/.exec(initial.stdout);
assert.ok(Boolean(match),'CLI should print the login and generated password once');
assert.equal(match[1],'43');
const repeated = cli('create');
assert.notEqual(repeated.status,0);
assert.equal(repeated.stdout,'');
const signIn = password => fetch(origin+'/api/login',{method:'POST',headers:{origin,'content-type':'application/json'},
  body:JSON.stringify({login:'43',password})});
const signed = await signIn(match[2]);
assert.equal(signed.status,200);
const cookie=signed.headers.get('set-cookie')?.split(';')[0];
assert.ok(Boolean(cookie));
const profile=()=>fetch(origin+'/api/me',{headers:{cookie}});
const expectedCommit=process.argv[2];
assert.match(expectedCommit,/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
assert.deepEqual(await (await profile()).json(),{telegramUserId:'43',role:'admin',canEdit:true,buildCommit:expectedCommit});
console.log('Запущенный образ сообщает коммит checkout:', expectedCommit);

const catalogResponse = await fetch(origin+'/api/credentials',{headers:{cookie}});
assert.equal(catalogResponse.status,200);
const catalog = await catalogResponse.json();
assert.deepEqual(catalog.entries.find(entry=>entry.name==='JARVIS_CFG_CINEMA__SEARCH_LIMIT'),{
  kind:'CFG',group:'CINEMA',field:'SEARCH_LIMIT',name:'JARVIS_CFG_CINEMA__SEARCH_LIMIT',present:true,value:'3',
});
assert.deepEqual(catalog.entries.find(entry=>entry.name==='JARVIS_CRED_TEST__API_KEY'),{
  kind:'CRED',group:'TEST',field:'API_KEY',name:'JARVIS_CRED_TEST__API_KEY',present:true,
});
assert.doesNotMatch(JSON.stringify(catalog),/deploy-credential-sentinel|APP_TELEGRAM_BOT_TOKEN/);

const inputResponse = await fetch(origin+'/api/runs/'+cinemaRun.id+'/actions',{
  method:'POST',headers,body:JSON.stringify({step:cinemaRun.step,stepId:cinemaRun.stepId,event:'submit',data:{query:'Проверка лимита'}}),
});
assert.equal(inputResponse.status,200);
const pool = new pg.Pool();
try {
  let input;
  for (let attempt=0; attempt<80 && !input; attempt++) {
    const result=await pool.query('SELECT input FROM jarvis_native_commands WHERE run=$1 AND node=$2',[cinemaRun.id,'search']);
    input=result.rows[0]?.input;
    if(!input)await sleep(100);
  }
  assert.equal(input?.limit,3,'Worker uses the configured limit at the search operation boundary');
  assert.equal(input.query,'Проверка лимита');
} finally {
  await pool.end();
}
console.log('Деплой передаёт открытые настройки и метаданные credential, worker выбирает лимит 3.');

assert.equal(cli('reset').status,0);
assert.equal((await profile()).status,401);
assert.equal((await signIn(match[2])).status,401);
console.log('CLI администратора: создание, защита от повтора и сброс проверены.');
