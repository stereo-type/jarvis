import assert from 'node:assert/strict';
import { test } from 'node:test';
import { browserAccess } from '../src/telegram/web-access.ts';

const owner='203.0.113.115';
const base={JARVIS_WEB_ADMIN_IP:owner,JARVIS_ADMIN_USER_IDS:'42',JARVIS_ALLOWED_USER_IDS:'42,43',
  JARVIS_PUBLIC_URL:'https://jarvis.example'};
function request(peer:string, forwarded?:string, extra:Record<string,string>={}) {
  return {socket:{remoteAddress:peer},headers:{host:'jarvis.example','x-forwarded-for':forwarded,...extra}};
}

test('прямой веб-вход привязан к точному адресу, сайту и whitelisted администратору',()=>{
  const access=browserAccess(base);
  assert.equal(access(request('::ffff:'+owner)).actor,'42');
  assert.equal(access(request('203.0.113.1',owner)).actor,undefined);
  assert.equal(access(request(owner,undefined,{origin:'https://other.example'})).actor,undefined);
  assert.equal(access(request(owner,undefined,{host:'other.example'})).actor,undefined);
  for(const changed of [{JARVIS_WEB_ADMIN_IP:''},{JARVIS_WEB_ADMIN_IP:'10.0.0.1'},
    {JARVIS_ADMIN_USER_IDS:'42,43'},{JARVIS_ALLOWED_USER_IDS:'43'},{JARVIS_WEB_OWNER_ID:'43'}])
    assert.equal(browserAccess({...base,...changed})(request(changed.JARVIS_WEB_ADMIN_IP||owner)).actor,undefined);
  assert.equal(browserAccess({...base,JARVIS_WEB_OWNER_ID:'43',JARVIS_ADMIN_USER_IDS:'42,43'})(request(owner)).actor,'43');
  assert.equal(browserAccess({...base,JARVIS_WEB_ADMIN_IP:'2001:db8::1'})(request('2001:db8:0::1')).actor,'42');
});

test('Jarvis принимает адрес от цепочки явно доверенных прокси и показывает отдельно адрес соединения',()=>{
  const access=browserAccess({...base,JARVIS_TRUSTED_PROXY_IPS:'10.0.0.4,10.0.0.5'});
  const expected=access(request('::ffff:10.0.0.4',owner+', 10.0.0.5'));
  assert.equal(expected.actor,'42');
  assert.equal(expected.info.peerIp,'10.0.0.4');
  assert.equal(expected.info.clientIp,owner);
  for (const header of [undefined,'invalid',owner+', 198.51.100.9',owner+', invalid', '10.0.0.5'])
    assert.equal(access(request('10.0.0.4',header,{'x-real-ip':owner})).actor,undefined);
  const direct=access(request('10.0.0.6',owner));
  assert.equal(direct.actor,undefined);
  assert.deepEqual(direct.info.forwarded,[owner]);
});
