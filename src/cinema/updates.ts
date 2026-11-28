import { ConnectionResolver } from '../config/connections.ts';
import { fetchTelegram } from './telegram-fetch.ts';
import { telegramFailure } from './telegram-error.ts';
import { networkReason, receiptPath } from './webhook.ts';

export class TelegramInboxError extends Error {}

// Telegram retains unacknowledged updates. Only advance the offset after all database handlers succeed.
export async function pollCinemaUpdates(env:NodeJS.ProcessEnv, signal:AbortSignal,
  receive:(update:unknown)=>Promise<void>, ready:()=>Promise<void>, http:typeof fetch=fetchTelegram) {
  const telegram=new ConnectionResolver(env).telegram();
  if (!telegram)
    throw new TelegramInboxError('Проверьте токен Jarvis и числовой ID Filmobot.');
  const {token}=telegram;

  async function call(method:string, body:object):Promise<unknown> {
    try {
      const response=await http('https://api.telegram.org/bot'+token+'/'+method,{
        method:'POST',redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(30000)]),
        headers:{'content-type':'application/json'},body:JSON.stringify(body),
      });
      const data=await response.json();
      if (!response.ok || data?.ok!==true)
        throw new TelegramInboxError(telegramFailure(method,response.status,data,token));
      return data.result;
    } catch (err) {
      if (err instanceof TelegramInboxError || signal.aborted) throw err;
      throw new TelegramInboxError(method+' · '+(networkReason(err)??'не удалось прочитать ответ Telegram'));
    }
  }

  const info=await call('getWebhookInfo',{}) as {url?:unknown}|null;
  if (typeof info?.url!=='string') throw new TelegramInboxError('Некорректный ответ getWebhookInfo');
  if (info.url) {
    const base=URL.parse(env.APP_PUBLIC_URL??'');
    if (base?.protocol!=='https:' || info.url!==new URL(receiptPath,base).href)
      throw new TelegramInboxError('У токена зарегистрирован другой webhook. Проверьте токен Jarvis.');
    if (await call('deleteWebhook',{drop_pending_updates:false})!==true)
      throw new TelegramInboxError('Telegram не подтвердил переключение на getUpdates.');
  }

  let first=true;
  let offset:number|undefined;
  while (!signal.aborted) {
    const updates=await call('getUpdates',{offset,timeout:first?0:15,limit:50,allowed_updates:['message']});
    if (!Array.isArray(updates)) throw new TelegramInboxError('Telegram вернул некорректный список обновлений.');
    offset=undefined;
    for (const update of updates) {
      if (!Number.isSafeInteger(update?.update_id) || update.update_id<0)
        throw new TelegramInboxError('В ответе Telegram отсутствует ID обновления.');
      await receive(update);
      offset=update.update_id+1;
    }
    if (first) {
      await ready();
      first=false;
    }
  }
}
