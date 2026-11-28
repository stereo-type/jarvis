import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { launchData } from './init-data.ts';

const app = 'http://app:8080';

async function session(actor: number) {
  const login = await fetch(app + '/api/session', {
    method:'POST',
    headers:{'content-type':'application/json'},
    body:JSON.stringify({initData:launchData(actor)}),
  });
  assert.equal(login.status,200);
  const {token} = await login.json();
  return async (path: string, status: number, data?: object, method = data ? 'POST' : 'GET') => {
    const response = await fetch(app + path, {
      method,
      headers:{authorization:'Bearer '+token,'content-type':'application/json'},
      ...(data ? {body:JSON.stringify(data)} : {}),
    });
    const result = await response.json();
    assert.equal(response.status,status,path+' '+JSON.stringify(result));
    return result;
  };
}

test('общий каталог атомарно переключает ревизию, личные запуски сохраняются после снятия', async () => {
  const [admin, first, second] = await Promise.all([session(42),session(43),session(44)]);
  const id = 'catalog.echo';
  const family = '/api/workflows/'+id;
  const editor = '/api/admin/workflows/'+id;
  const create = {id,title:'Семейная форма',description:'Опубликованное описание'};
  await first('/api/admin/workflows',403,create);
  const draft = await admin('/api/admin/workflows',201,create);
  assert.equal(draft.status,'draft');
  await first(family,404);
  await first(editor+'/draft',403);
  const graph = {...draft.graph,nodes:[
    {id:'start',type:'ui.form',title:'Введите текст',position:[0,0],
      fields:[{key:'text',label:'Текст',type:'string'}],on:{submit:'done'}},
    {id:'done',type:'ui.result',title:'Готово v1',position:[100,0]},
  ]};
  const expected = {revision:0,version:draft.version};
  await admin(editor+'/validate',422,expected);
  const saved = await admin(editor+'/draft',200,{...expected,graph},'PUT');
  await admin(editor+'/validate',200,{revision:0,version:saved.version});
  const initial = await admin(editor+'/publish',200,{revision:0,version:saved.version});
  assert.equal(initial.publishedRevision,1);
  assert.equal(initial.status,'published');
  assert.equal(initial.hasDraft,false);
  assert.deepEqual(await first(family,200),{...create,revision:1});
  assert.deepEqual(await first('/api/workflows',200),await second('/api/workflows',200));

  const requestId = randomUUID();
  const start = () => first(family+'/runs',201,{requestId});
  const [old,retry,other] = await Promise.all([start(),start(),second(family+'/runs',201,{requestId})]);
  assert.equal(retry.id,old.id);
  assert.notEqual(old.id,other.id);
  assert.equal(old.revision,1);
  assert.equal(other.revision,1);
  const firstPage = await first('/api/runs?workflow='+id+'&limit=1',200);
  assert.deepEqual(firstPage.runs.map((run:{id:string})=>run.id),[old.id]);
  assert.equal(firstPage.next,null);
  await second('/api/runs/'+old.id,404);
  await second('/api/runs/'+old.id+'/history',404);
  await admin('/api/runs/'+old.id+'/history',404);
  const action = {step:'start',event:'submit',data:{text:'Fixture'}};
  await second('/api/runs/'+old.id+'/actions',404,action);

  const draftV2 = {...initial.graph,title:'Новая форма',nodes:[
    initial.graph.nodes[0],{...initial.graph.nodes[1],title:'Готово v2'},
  ]};
  const saveBody = {revision:1,version:null,graph:draftV2};
  const save = () => fetch(app+editor+'/draft',{method:'PUT',headers:adminHeaders,body:JSON.stringify(saveBody)});
  const auth = await fetch(app+'/api/session',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({initData:launchData(42)})});
  assert.equal(auth.status,200);
  const adminHeaders = {'content-type':'application/json',authorization:'Bearer '+(await auth.json()).token};
  const submissions = await Promise.all([save(),save()]);
  assert.deepEqual(submissions.map(response=>response.status).sort(),[200,409]);
  const v2Draft = await submissions.find(response=>response.ok)!.json();
  await submissions.find(response=>!response.ok)!.json();
  assert.equal(v2Draft.status,'published');
  assert.equal(v2Draft.hasDraft,true);
  assert.equal(v2Draft.publishedRevision,1);
  assert.deepEqual(await first(family,200),{...create,revision:1});
  const v2 = await admin(editor+'/publish',200,{revision:1,version:v2Draft.version});
  assert.equal(v2.publishedRevision,2);
  assert.equal((await first(family,200)).title,'Новая форма');
  const fresh = await first(family+'/runs',201,{requestId:randomUUID()});
  assert.equal(fresh.revision,2);
  const twoRuns = await first('/api/runs?workflow='+id+'&limit=1',200);
  assert.deepEqual(twoRuns.runs.map((run:{id:string})=>run.id),[fresh.id]);
  assert.equal(twoRuns.next,fresh.id);
  const older = await first('/api/runs?workflow='+id+'&limit=1&after='+twoRuns.next,200);
  assert.deepEqual(older.runs.map((run:{id:string})=>run.id),[old.id]);
  await first(editor+'/unpublish',403,{publishedRevision:2});
  const removed = await admin(editor+'/unpublish',200,{publishedRevision:2});
  assert.equal(removed.status,'unpublished');
  await first(family,404);
  await first(family+'/runs',404,{requestId:randomUUID()});
  assert.equal((await start()).id,old.id);
  assert.equal((await first('/api/runs/'+old.id+'/actions',200,action)).title,'Готово v1');
  assert.equal((await first('/api/runs/'+fresh.id+'/actions',200,action)).title,'Готово v2');
  assert.equal((await second('/api/runs/'+other.id+'/actions',200,action)).title,'Готово v1');
  assert.deepEqual(await second('/api/runs/'+other.id+'/history',200),[]);
  const revisions = await admin(editor+'/revisions',200);
  assert.deepEqual(revisions.map((rev:{active:boolean})=>rev.active),[false,false]);
  await admin(editor+'/publish',200,{publishedRevision:null,revision:1});
  assert.equal((await second(family,200)).revision,1);
});

test('два участника видят собственные попытки одного опубликованного workflow', {timeout:30000}, async () => {
  const family = '/api/workflows/cinema.search-and-download';
  const [admin, first, second] = await Promise.all([session(42),session(43),session(44)]);
  const requestId=randomUUID();
  const search={step:'query',event:'submit',data:{query:'Общий фильм'}};
  async function run(api: Awaited<ReturnType<typeof session>>) {
    const started=await api(family+'/runs',201,{requestId});
    const path='/api/runs/'+started.id;
    assert.equal((await api(path+'/actions',200,search)).id,started.id);
    for (let attempt=0; attempt<80; attempt++) {
      if ((await api(path,200)).step==='choose') {
        const history=await api(path+'/history',200);
        assert.equal(history.length,1);
        assert.equal(history[0].outcome,'success');
        return {started, history};
      }
      await sleep(100);
    }
    assert.fail('Поиск не дошёл до выбора');
  }
  const [a,b]=await Promise.all([run(first),run(second)]);
  assert.equal(a.started.revision,b.started.revision);
  assert.notEqual(a.started.id,b.started.id);
  assert.notEqual(a.history[0].request,b.history[0].request);
  await first('/api/runs/'+b.started.id+'/history',404);
  await second('/api/runs/'+a.started.id+'/history',404);
  const editor='/api/admin/workflows/cinema.search-and-download';
  const revision=a.started.revision;
  await admin(editor+'/unpublish',200,{publishedRevision:revision});
  await first('/api/runs',404,{});
  const previous='/api/runs/'+a.started.id;
  const view=await first(previous,200);
  assert.equal(view.revision,revision);
  await first(previous+'/actions',200,{step:'choose',event:'cancel'});
  await admin(editor+'/publish',200,{publishedRevision:null,revision});
});
