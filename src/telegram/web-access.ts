import type { IncomingHttpHeaders } from 'node:http';
import { BlockList, isIP } from 'node:net';

function address(raw:string|undefined):string|undefined {
  if (!raw || raw.includes('%')) return;
  if (isIP(raw)===4) return raw;
  if (isIP(raw)!==6) return;
  const ip=new URL('http://['+raw+']/').hostname.slice(1,-1);
  const mapped=/^::ffff:([a-f0-9]+):([a-f0-9]+)$/.exec(ip);
  if (!mapped) return ip;
  const halves=mapped.slice(1).map(value=>parseInt(value,16));
  return halves.flatMap(n=>[n>>>8,n&255]).join('.');
}

const local=new BlockList();
for (const [base,bits] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],
  ['169.254.0.0',16],['172.16.0.0',12],['192.168.0.0',16],['198.18.0.0',15],['224.0.0.0',3]] as const)
  local.addSubnet(base,bits,'ipv4');

export function browserAccess(env:NodeJS.ProcessEnv) {
  const ids=(value:string|undefined)=>(value??'').split(',').map(s=>s.trim()).filter(Boolean);
  const admins=new Set(ids(env.JARVIS_ADMIN_USER_IDS));
  const owner=env.JARVIS_WEB_OWNER_ID?.trim() || (admins.size===1?[...admins][0]:undefined);
  const allowed=new Set(ids(env.JARVIS_ALLOWED_USER_IDS));
  const ip=address(env.JARVIS_WEB_ADMIN_IP?.trim());
  const publicIp=ip && (isIP(ip)===4?!local.check(ip,'ipv4'):/^[23]/.test(ip));
  const trusted=new Set(ids(env.JARVIS_TRUSTED_PROXY_IPS).map(address).filter((s):s is string=>!!s));
  const origin=URL.parse(env.JARVIS_PUBLIC_URL??'');
  if (env.JARVIS_WEB_ADMIN_IP && (!publicIp || !owner || !admins.has(owner) || !allowed.has(owner) || !origin))
    console.warn('Веб-вход выключен. Проверьте публичный IP, домен и Telegram ID владельца в обоих списках доступа.');

  return (req:{headers:IncomingHttpHeaders; socket:{readonly remoteAddress?:string|undefined}})=>{
    const peer=address(req.socket.remoteAddress);
    const raw=req.headers['x-forwarded-for'];
    const chain=typeof raw==='string'?raw.split(',').map(s=>address(s.trim())):[];
    const real=req.headers['x-real-ip'];
    let client=peer;
    if (peer && trusted.has(peer)) {
      // Each trusted hop appends its direct peer or overwrites the header at the edge.
      for (let i=chain.length-1;client && trusted.has(client);i--) client=i>=0?chain[i]:undefined;
    }
    const sameSite=!!origin && req.headers.host?.toLowerCase()===origin.host &&
      (!req.headers.origin || req.headers.origin===origin.origin);
    const actor=publicIp && client===ip && sameSite && owner && admins.has(owner) && allowed.has(owner)?owner:undefined;
    return {actor,info:{clientIp:client??null,peerIp:peer??null,forwarded:chain.slice(-8).filter(Boolean),realIp:typeof real==='string'?address(real)??null:null,
      trustedProxy:!!peer && trusted.has(peer),canEnter:!!actor}};
  };
}
