import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { lookup } from 'node:dns/promises';
import { readFile } from 'node:fs/promises';
import { connect, isIP, type Socket } from 'node:net';
import { networkInterfaces } from 'node:os';
import { promisify } from 'node:util';
import { EnvHttpProxyAgent } from 'undici';
import { networkReason, receiptPath } from './webhook.ts';
import { telegramDescription, telegramFailure } from './telegram-error.ts';

export type Note=(message:string)=>void;
const exec=promisify(execFile);
const host='api.telegram.org';

function failure(error:unknown) {
  return networkReason(error) ?? 'причина недоступна';
}

async function routes(name:string,note:Note) {
  const begin=Date.now();
  const signal=AbortSignal.timeout(3000);
  try {
    const ips=await Promise.race([lookup(name,{all:true}),new Promise<never>((_,reject)=>{
      signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
    })]);
    note('DNS '+name+' → '+ips.map(x=>x.address).join(', ')+' · '+(Date.now()-begin)+' мс');
    for(const ip of [ips.find(x=>x.family===4),ips.find(x=>x.family===6)]) {
      if (!ip || !isIP(ip.address)) continue;
      try {
        const {stdout}=await exec('ip',['-'+ip.family,'route','get',ip.address],{timeout:1500,maxBuffer:4096});
        const fields=stdout.match(/\b(?:via|dev|src|table)\s+[\w.:@%-]+/g);
        note('Маршрут к '+ip.address+' · '+(fields?.join(' · ') || 'маршрут без указания шлюза'));
      } catch {note('Маршрут к '+ip.address+' · ядро или утилита ip не вернули маршрут');}
    }
  } catch(error) {note('DNS '+name+' · '+failure(error));}
}

async function tcp(name:string,port:number,note:Note,onAddress:(ip:string|undefined)=>void) {
  const begin=Date.now();
  await new Promise<void>(resolve=>{
    const socket=connect({host:name,port,signal:AbortSignal.timeout(4000)});
    socket.on('connectionAttempt',onAddress);
    socket.once('connect',()=>{
      onAddress(socket.remoteAddress);
      note('Контрольный TCP · '+socket.localAddress+' → '+socket.remoteAddress+':'+socket.remotePort+' · '+(Date.now()-begin)+' мс');
      socket.destroy();
    });
    socket.once('error',error=>note('Контрольный TCP '+name+':'+port+' · '+(networkReason(error) ??
      (error.name==='AbortError'?'тайм-аут':'ошибка соединения'))+' · '+(Date.now()-begin)+' мс'));
    socket.once('close',()=>resolve());
  });
}

async function hops(ip:string,note:Note) {
  note('Трассировка UDP до '+ip+' · до 6 переходов, * означает отсутствие ответа');
  try {
    const {stdout}=await exec(isIP(ip)===6?'traceroute6':'traceroute',['-n','-q','1','-m','6','-w','1',ip],
      {timeout:7500,maxBuffer:8192});
    const rows=stdout.split('\n').map(s=>s.trim()).filter(s=>/^\d+\s+[\da-f:.*]/i.test(s)).slice(0,6);
    for(const line of rows)note('Переход '+line);
    if(!rows.length)note('Трассировка не вернула адреса переходов');
  } catch(error) {
    const e=error as {code?:unknown;stdout?:string};
    for (const line of (e.stdout??'').split('\n').filter(s=>/^\s*\d+\s+[\da-f:.*]/i.test(s)).slice(0,6))note('Переход '+line.trim());
    note(e.code==='ENOENT'?'Трассировка недоступна в образе':'Трассировка прервана или недоступна с правами контейнера');
  }
}

export async function traceTelegram(side:'app'|'worker',env:NodeJS.ProcessEnv,note:Note) {
  const interfaces=Object.entries(networkInterfaces()).flatMap(([name,list])=>
    (list??[]).filter(ip=>!ip.internal).map(ip=>name+' '+(ip.cidr??ip.address)));
  note('Интерфейсы контейнера · '+(interfaces.join(', ') || 'только loopback'));
  const table=await readFile('/proc/net/route','utf8').catch(()=>'');
  for(const line of table.trim().split('\n').slice(1,65)) {
    const [dev,destination,gateway,,, ,metric,mask]=line.trim().split(/\s+/);
    if(destination!=='00000000' || mask!=='00000000' || !gateway || !/^[a-f\d]{8}$/i.test(gateway))continue;
    const address=Array.from(Buffer.from(gateway,'hex').reverse()).join('.');
    note('Маршрут IPv4 по умолчанию · '+dev+' · шлюз '+address+' · метрика '+metric);
  }
  const resolv=await readFile('/etc/resolv.conf','utf8').catch(()=>'');
  note('DNS-серверы · '+(Array.from(resolv.matchAll(/^nameserver\s+([^\s#]+)/gm),m=>m[1]).filter(x=>x && isIP(x)).join(', ')||'не указаны'));
  const proxy=(env.https_proxy??env.HTTPS_PROXY) || (env.http_proxy??env.HTTP_PROXY);
  let proxyHost='';
  if (proxy) {
    const url=URL.parse(proxy);
    if (!url) {note('Некорректный адрес прокси контейнера');return false;}
    proxyHost=url.hostname.replace(/^\[|\]$/g,'');
    note('Настроен прокси '+url.protocol+'//'+url.host+' · исключения NO_PROXY '+((env.no_proxy??env.NO_PROXY)?'заданы':'пусты'));
  } else note('HTTP(S)-прокси в контейнере не задан');
  await Promise.all([...new Set([host,proxyHost].filter(Boolean))].map(name=>routes(name,note)));
  const token=env.JARVIS_BOT_TOKEN;
  if (!token) {note('Токен Jarvis отсутствует в контейнере');return false;}

  // A fresh production-equivalent dispatcher exposes connection setup even when the normal pool is warm.
  const dispatcher=new EnvHttpProxyAgent();
  const context=new AsyncLocalStorage<boolean>();
  const transport=channel('undici:client:beforeConnect');
  const sending=channel('undici:client:sendHeaders');
  const headers=channel('undici:request:headers');
  const connectError=channel('undici:client:connectError');
  const netSocket=channel('net.client.socket');
  const sockets:Promise<void>[]=[];
  let traced=false;
  function traceHop(ip:string|undefined) {
    if(!traced && ip && isIP(ip)){
      traced=true;sockets.push(hops(ip,note));
    }
  }
  function observeSocket(value:unknown) {
    if(!context.getStore())return;
    const {socket}=value as {socket:Socket};
    socket.on('connectionAttempt',(ip,port)=>{
      note('Попытка TCP · '+ip+':'+port);
      traceHop(ip);
    });
    socket.once('connect',()=>{
      note('TCP установлен · '+socket.localAddress+' → '+socket.remoteAddress+':'+socket.remotePort);
      traceHop(socket.remoteAddress);
    });
  }
  const seen=new Set<string>();
  function startSocket(value:unknown) {
    if(!context.getStore())return;
    const params=(value as {connectParams:{hostname:string;port:string;protocol:string}}).connectParams;
    const name=params.hostname;
    const port=Number(params.port || (params.protocol==='https:'?443:80));
    if ((name!==host && name!==proxyHost) || seen.has(name+':'+port))return;
    seen.add(name+':'+port);
    note('Транспорт HTTPS · '+name+':'+port+(name===proxyHost?' (прокси)':' (Telegram)'));
    // A tunnel also emits a logical connection event for Telegram. Do not open a direct socket around a proxy.
    if(!proxyHost || name===proxyHost)context.exit(()=>sockets.push(tcp(name,port,note,traceHop)));
  }
  function sent(value:unknown) {
    if (!context.getStore())return;
    const {request,socket}=value as {request:{method:string};socket:{remoteAddress?:string;remotePort?:number;getProtocol?:()=>string|null;authorized?:boolean}};
    note(request.method==='CONNECT'?'Прокси · отправлен CONNECT к Telegram':
      'HTTPS · '+(socket.getProtocol?.()??'соединение установлено')+(socket.authorized?' · сертификат подтверждён':'')+
      ' · отправлен запрос Telegram'+(socket.remoteAddress?' · сокет '+socket.remoteAddress+':'+socket.remotePort:''));
  }
  function proxyResponse(value:unknown) {
    if (!context.getStore())return;
    const {request,response}=value as {request:{method:string};response:{statusCode:number}};
    if(request.method==='CONNECT')note('Прокси ответил на CONNECT · HTTP '+response.statusCode);
  }
  function failedConnect(value:unknown) {
    if(context.getStore())note('Ошибка при установке соединения · '+failure((value as {error:unknown}).error));
  }
  transport.subscribe(startSocket);
  sending.subscribe(sent);
  headers.subscribe(proxyResponse);
  connectError.subscribe(failedConnect);
  netSocket.subscribe(observeSocket);
  try {
    const method=side==='app'?'getWebhookInfo':'getMe';
    note('Запрос Telegram '+method+' · тайм-аут 10 с');
    const begin=Date.now();
    return await context.run(true,async()=>{
      const options={method:'POST',redirect:'error' as const,signal:AbortSignal.timeout(10000),dispatcher};
      const result=await fetch('https://'+host+'/bot'+token+'/'+method,options);
      note('Telegram '+method+' · HTTP '+result.status+' · '+(Date.now()-begin)+' мс');
      const data=await result.json().catch(()=>null);
      if(!result.ok || data?.ok!==true) {note(telegramFailure(method,result.status,data,token));return false;}
      if(side==='worker'){
        const ok=data.result?.is_bot===true && String(data.result.id)===token.split(':')[0];
        note(ok?'Telegram подтвердил токен бота Jarvis':'Ответ getMe не соответствует боту Jarvis');
        return ok;
      }
      const expected=URL.parse(env.JARVIS_PUBLIC_URL??'');
      const matches=Boolean(expected && data.result?.url===new URL(receiptPath,expected).href);
      note(!data.result?.url?'Webhook · адрес для ответов отсутствует':matches?'Webhook · адрес Jarvis зарегистрирован':'Webhook · зарегистрирован другой адрес');
      if(Number.isSafeInteger(data.result?.pending_update_count))note('Telegram · ожидающих доставки обновлений '+data.result.pending_update_count);
      if(Number.isSafeInteger(data.result?.last_error_date)){
        const date=new Date(data.result.last_error_date*1000);
        const reason=telegramDescription(data.result.last_error_message,token,env.JARVIS_CINEMA_WEBHOOK_SECRET??'');
        if (Number.isFinite(date.getTime()))note('Последняя ошибка доставки Telegram → Jarvis · '+date.toISOString()+(reason?' · '+reason:''));
      }
      return matches;
    });
  } catch(error){note('Запрос к Telegram завершился ошибкой · '+failure(error));return false;}
  finally {
    transport.unsubscribe(startSocket);
    sending.unsubscribe(sent);
    headers.unsubscribe(proxyResponse);
    connectError.unsubscribe(failedConnect);
    netSocket.unsubscribe(observeSocket);
    for (const task of sockets) await task.catch(()=>{});
    context.disable();
    await dispatcher.destroy();
  }
}
