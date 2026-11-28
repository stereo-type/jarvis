import { createHmac, timingSafeEqual } from 'node:crypto';
import { fetchTelegram } from './telegram-fetch.ts';
import { telegramFailure } from './telegram-error.ts';

export const receiptPath = '/telegram/cinema/receipt';
export type CinemaStatus = {enabled:boolean; canSend:boolean; message?:string; checkedAt?:string};

export class WebhookSetupError extends Error {}

export function networkReason(error:unknown,depth=0):string|undefined {
  if (!(error instanceof Error) || depth>5) return;
  if (error.name==='TimeoutError') return 'истекло время ожидания ответа';
  const proxyStatus=/^Proxy response \(([1-5]\d{2})\)/i.exec(error.message);
  if (proxyStatus) return 'прокси вернул HTTP '+proxyStatus[1];
  const code='code' in error ? error.code : undefined;
  switch (code) {
    case 'ECONNREFUSED': return 'соединение отклонено (ECONNREFUSED)';
    case 'ENOTFOUND': case 'EAI_AGAIN': return 'DNS не смог определить сетевой адрес ('+code+')';
    case 'ENETUNREACH': case 'EHOSTUNREACH': return 'сетевой маршрут недоступен ('+code+')';
    case 'ECONNRESET': case 'EPIPE': case 'UND_ERR_SOCKET': return 'соединение оборвалось ('+code+')';
    case 'ETIMEDOUT': case 'UND_ERR_CONNECT_TIMEOUT': case 'UND_ERR_HEADERS_TIMEOUT':
    case 'UND_ERR_BODY_TIMEOUT': return 'истекло время ожидания ('+code+')';
    case 'CERT_HAS_EXPIRED': case 'DEPTH_ZERO_SELF_SIGNED_CERT': case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
    case 'SELF_SIGNED_CERT_IN_CHAIN': case 'ERR_TLS_CERT_ALTNAME_INVALID': case 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY':
      return 'не удалось проверить TLS-сертификат ('+code+')';
    case 'ERR_INVALID_URL': return 'некорректный адрес в сетевых настройках контейнера';
  }
  if (error instanceof AggregateError) {
    for (const cause of error.errors) {
      const reason=networkReason(cause,depth+1);
      if (reason) return reason;
    }
  }
  return networkReason(error.cause,depth+1);
}

export function cinemaWebhookSecret(env:NodeJS.ProcessEnv) {
  if (env.JARVIS_CINEMA_WEBHOOK_SECRET) return env.JARVIS_CINEMA_WEBHOOK_SECRET;
  if (!env.JARVIS_BOT_TOKEN) return '';
  return createHmac('sha256',env.JARVIS_BOT_TOKEN).update('jarvis/cinema/receipt/v1').digest('base64url');
}

export function initialCinemaStatus(mode:string|undefined, telegram:boolean):CinemaStatus {
  if (mode==='true') return telegram
    ? {enabled:true,canSend:false,message:'Подключаем Telegram для передачи в Filmobot.'}
    : {enabled:true,canSend:true};
  if (telegram && (mode===undefined || mode==='search')) return {
    enabled:true,canSend:false,message:'Доступен поиск. Для передачи в Filmobot включите JARVIS_CINEMA_ENABLED=true на Ubuntu.'
  };
  return {enabled:false,canSend:false,message:'Кино выключено на Ubuntu. Для поиска задайте JARVIS_CINEMA_ENABLED=search, для поиска и передачи — true.'};
}

export function checkSecret(secret: string, value: string | string[] | undefined) {
  if (!secret || typeof value !== 'string') return false;
  const expected = Buffer.from(secret);
  const actual = Buffer.from(value);
  return actual.length===expected.length && timingSafeEqual(actual,expected);
}

// Telegram has a single update consumer per bot. An existing webhook on another URL belongs to its owner.
export async function registerCinemaWebhook(env:NodeJS.ProcessEnv, http:typeof fetch=fetchTelegram) {
  const token = env.JARVIS_BOT_TOKEN;
  const secret = cinemaWebhookSecret(env);
  const peer = env.JARVIS_FILMOBOT_ID ?? '';
  const url = URL.parse(env.JARVIS_PUBLIC_URL ?? '');
  if (!url || url.protocol!=='https:' || url.username || url.password || url.pathname!=='/' || url.search || url.hash)
    throw new WebhookSetupError('Для передачи укажите HTTPS-домен Jarvis в JARVIS_PUBLIC_URL.');
  if (!token || !/^[1-9]\d*$/.test(peer) || peer===token.split(':')[0])
    throw new WebhookSetupError('Проверьте JARVIS_FILMOBOT_ID на Ubuntu. Нужен числовой ID Filmobot.');
  if (!secret || !/^[a-zA-Z0-9_-]{16,256}$/.test(secret))
    throw new WebhookSetupError('Задайте JARVIS_CINEMA_WEBHOOK_SECRET на Ubuntu согласно .env.example.');
  url.pathname = receiptPath;
  const api = async (method:'getWebhookInfo'|'setWebhook',params:object) => {
    const stage=method==='getWebhookInfo'?'Проверка адреса для ответов Filmobot':'Регистрация адреса для ответов Filmobot';
    try {
      const res = await http('https://api.telegram.org/bot'+token+'/'+method,{
        method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),headers:{'content-type':'application/json'},body:JSON.stringify(params)
      });
      if (!res.ok) {
        const body=await res.json().catch(()=>null) as {description?:unknown}|null;
        const description=typeof body?.description==='string'?body.description:'';
        let reason='';
        if (method==='setWebhook' && /bad webhook: failed to resolve host/i.test(description))
          reason=' Telegram не смог определить IP публичного домена Jarvis.';
        if (res.status===401) reason=' Telegram отклонил токен Jarvis.';
        if (res.status===407) reason=' Прокси требует авторизацию.';
        throw new WebhookSetupError(stage+' — '+telegramFailure(method,res.status,body,token,secret)+'.'+reason);
      }
      const data = await res.json() as {ok?:boolean;result?:unknown}|null;
      if (data?.ok!==true) throw new WebhookSetupError(stage+' — '+telegramFailure(method,res.status,data,token,secret));
      return data.result;
    } catch (err) {
      if (err instanceof WebhookSetupError) throw err;
      const reason=networkReason(err) ?? (err instanceof SyntaxError?'получен ответ не в формате JSON':'не удалось получить ответ');
      throw new WebhookSetupError(stage+' — при обращении к api.telegram.org '+reason+'.');
    }
  };
  const current = await api('getWebhookInfo',{}) as {url:string};
  if (typeof current?.url!=='string') throw new WebhookSetupError('Telegram вернул некорректные сведения об адресе для ответов Filmobot.');
  if (current.url && current.url!==url.href) {
    throw new WebhookSetupError('У бота уже зарегистрирован другой webhook. Проверьте токен Jarvis.');
  }
  if (await api('setWebhook',{url:url.href,secret_token:secret,allowed_updates:['message'],drop_pending_updates:false})!==true)
    throw new WebhookSetupError('Telegram не подтвердил регистрацию адреса для ответов Filmobot.');
}
