import type { Pool } from 'pg';
import { ConnectionResolver } from '../config/connections.ts';
import type { NativeOperationRegistration, NativeRuntimeOptions } from '../runner/native-runtime.ts';
import { NativeCinemaLocal, localCinemaOperations } from './native-local.ts';

export function nativeCinemaOptions(pool: Pool, env: NodeJS.ProcessEnv): NativeRuntimeOptions {
  const local=new NativeCinemaLocal(pool,env);
  const resolver=new ConnectionResolver(env);
  const [search,fetch]=localCinemaOperations;
  const operations: NativeOperationRegistration[] = [
    {operation:search!,execute:(_node,input,context)=>local.search(input,context)},
    {operation:fetch!,execute:(_node,input,context)=>local.fetch(input,context)},
  ];
  return {
    operations,
    selection:local,
    readSetting(name,shape) {
      const raw=resolver.setting(name);
      return raw === undefined || shape.type==='string' ? raw : JSON.parse(raw);
    },
  };
}
