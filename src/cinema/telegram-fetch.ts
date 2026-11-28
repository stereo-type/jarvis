import { EnvHttpProxyAgent } from 'undici';

let dispatcher:EnvHttpProxyAgent|undefined;

// Keep Docker's proxy and NO_PROXY policy scoped to Telegram traffic.
export const fetchTelegram:typeof fetch = (input,init) => {
  dispatcher ??= new EnvHttpProxyAgent();
  const options={...init,dispatcher};
  return fetch(input,options);
};
