import assert from 'node:assert/strict';

export async function activateLegacyCinema(app: string, bearer: string) {
  const endpoint=app+'/api/admin/workflows/cinema.search-and-download';
  const headers={authorization:'Bearer '+bearer,'content-type':'application/json'};
  const revisions=await fetch(endpoint+'/revisions',{headers});
  assert.equal(revisions.status,200);
  const versions=await revisions.json() as {revision:number;active:boolean}[];
  const active=versions.find(revision=>revision.active)?.revision ?? null;
  if (active!==1) {
    const result=await fetch(endpoint+'/publish',{method:'POST',headers,body:JSON.stringify({publishedRevision:active,revision:1})});
    assert.equal(result.status,200,await result.text());
  }
  return Math.max(...versions.map(version=>version.revision))+1;
}
