import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { launchData } from './init-data.ts';

const app='http://app:8080';

test('административный API отклоняет неизвестное подключение и сохраняет публикацию', async ()=>{
  const session=await fetch(app+'/api/session',{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({initData:launchData()}),
  });
  assert.equal(session.status,200);
  const {token}=await session.json();
  async function api(path:string,data?:object,method=data?'POST':'GET') {
    const response=await fetch(app+'/api/'+path,{
      method,headers:{authorization:'Bearer '+token,'content-type':'application/json'},
      ...(data && {body:JSON.stringify(data)}),
    });
    return {status:response.status,body:await response.json()};
  }
  const {body:cinema}=await api('cinema');
  const {body:connections}=await api('connections');
  assert.equal(cinema.enabled,true);
  assert.equal(cinema.canSend,false);
  assert.equal(connections.find((entry:{id:string})=>entry.id==='telegram-family')?.credential.present,false);

  const id='fixture.connections';
  const endpoint='admin/workflows/'+id;
  const graph=JSON.parse(await readFile('examples/workflows/cinema-search-v2.json','utf8'));
  graph.id=id;
  const created=await api('admin/workflows',{id,title:graph.title,schemaVersion:graph.schemaVersion,graph});
  assert.equal(created.status,201);
  const cursor={revision:created.body.revision,version:created.body.version};
  const valid=await api(endpoint+'/validate',cursor);
  assert.equal(valid.status,200,JSON.stringify(valid.body));
  const initialPublication=await api(endpoint+'/publish',cursor);
  assert.equal(initialPublication.status,200,JSON.stringify(initialPublication.body));
  const active=await api('workflows/'+id);
  assert.equal(active.status,200);

  graph.nodes.find((node:{nodeId:string})=>node.nodeId==='remote-search').connectionId='telegram-old';
  const nextCursor={revision:active.body.revision,version:null};
  const validation=await api(endpoint+'/validate',{...nextCursor,graph});
  const draft=await api(endpoint+'/draft',{...nextCursor,graph},'PUT');
  assert.equal(draft.status,200);
  const publication=await api(endpoint+'/publish',{revision:draft.body.revision,version:draft.body.version});
  const after=await api('workflows/'+id);

  for(const result of [validation,publication]) {
    assert.equal(result.status,422,JSON.stringify(result));
    assert.equal(result.body.nodeId,'remote-search');
    assert.equal(result.body.field,'connectionId');
  }
  assert.deepEqual(after,active);
});
