import { ConnectionResolver } from '../config/connections.ts';
import { createHmac, timingSafeEqual } from 'node:crypto';

export const receiptPath = '/telegram/cinema/receipt';
export const cinemaDisabledMessage = 'Кино выключено на Ubuntu. Для поиска задайте APP_CINEMA_ENABLED=search, для поиска и передачи — true.';
export type CinemaStatus = {enabled:boolean; canSend:boolean; message?:string; checkedAt?:string};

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
  if (env.APP_CINEMA_WEBHOOK_SECRET) return env.APP_CINEMA_WEBHOOK_SECRET;
  const token=new ConnectionResolver(env).credential('JARVIS_CRED_TELEGRAM__BOT_TOKEN');
  if (!token) return '';
  return createHmac('sha256',token).update('jarvis/cinema/receipt/v1').digest('base64url');
}

export function initialCinemaStatus(mode:string|undefined, telegram:boolean):CinemaStatus {
  if (mode==='true') return telegram
    ? {enabled:true,canSend:false,message:'Подключаем Telegram для передачи в Filmobot.'}
    : {enabled:true,canSend:true};
  if (telegram && (mode===undefined || mode==='search')) return {
    enabled:true,canSend:false,message:'Доступен поиск. Для передачи в Filmobot включите APP_CINEMA_ENABLED=true на Ubuntu.'
  };
  return {enabled:false,canSend:false,message:cinemaDisabledMessage};
}

export function checkSecret(secret: string, value: string | string[] | undefined) {
  if (!secret || typeof value !== 'string') return false;
  const expected = Buffer.from(secret);
  const actual = Buffer.from(value);
  return actual.length===expected.length && timingSafeEqual(actual,expected);
}
