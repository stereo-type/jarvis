import type { Pool } from 'pg';
import { ConnectionResolver } from '../config/connections.ts';
import type { NativeOperationRegistration, NativeRuntimeOptions } from '../runner/native-runtime.ts';
import { NativeCinemaLocal, localCinemaOperations } from './native-local.ts';

export function nativeLocalRegistrations(local: NativeCinemaLocal): readonly NativeOperationRegistration[] {
  const [search,fetch]=localCinemaOperations;
  return [
    {operation:search!,execute:(_node,input,context)=>local.search(input,context)},
    {operation:fetch!,execute:(_node,input,context)=>local.fetch(input,context)},
  ];
}

export function nativeCinemaOptions(pool: Pool, env: NodeJS.ProcessEnv, local = new NativeCinemaLocal(pool,env)): NativeRuntimeOptions {
  const resolver=new ConnectionResolver(env);
  return {
    operations:nativeLocalRegistrations(local),
    selection:local,
    readSetting(name,shape) {
      const raw=resolver.setting(name) ?? (name==='JARVIS_CFG_CINEMA__SEARCH_LIMIT' ? '5' : undefined);
      return raw === undefined || shape.type==='string' ? raw : JSON.parse(raw);
    },
  };
}
