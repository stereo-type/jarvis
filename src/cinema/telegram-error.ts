// Only server-provided diagnostic fields belong in the journal. Drop URLs, tokens and line controls.
export function telegramDescription(value:unknown,...secrets:string[]) {
  if (typeof value!=='string') return '';
  let text=value;
  for(const secret of secrets) {
    if(secret) text=text.replaceAll(secret,'[скрыто]');
  }
  return text.replace(/https?:\/\/\S+/gi,'[URL]')
    .replace(/\b(?:bot)?\d+:[\w-]{20,}/gi,'[скрыто]')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu,' ').trim().slice(0,512);
}

export function telegramFailure(method:string,status:number,body:unknown,...secrets:string[]) {
  const parts=['Telegram '+method,'HTTP '+status];
  if (body && typeof body==='object' && 'ok' in body && body.ok===false) {
    if ('error_code' in body && Number.isSafeInteger(body.error_code))parts.push('error_code='+body.error_code);
    const reason=telegramDescription('description' in body && body.description,...secrets);
    if(reason)parts.push(reason);
    const params='parameters' in body && body.parameters;
    if(params && typeof params==='object' && 'retry_after' in params && Number.isSafeInteger(params.retry_after))
      parts.push('retry_after='+params.retry_after+' с');
  } else {
    parts.push('ответ без описания ошибки Bot API');
  }
  return parts.join(' · ');
}
