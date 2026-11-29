export type WorkflowEnvKind = 'CRED' | 'CFG';

const workflowName = /^JARVIS_(CRED|CFG)_([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*)__([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*)$/;
const workflowFormat = 'JARVIS_CRED_<ГРУППА>__<ПОЛЕ> или JARVIS_CFG_<ГРУППА>__<ПОЛЕ>';

export function workflowEnvReference(name: string, expected?: WorkflowEnvKind): { kind: WorkflowEnvKind; group: string; field: string; name: string } | undefined {
  const match = workflowName.exec(name);
  if (match?.[0] !== name) return undefined;
  const kind = match[1] === 'CRED' ? 'CRED' : 'CFG';
  const group = match[2]!;
  const field = match[3]!;
  if (expected !== undefined && kind !== expected) return undefined;
  return { kind, group, field, name };
}

export const familyTelegramConnection = 'telegram-family';
const familyTelegram = {
  id: familyTelegramConnection, provider: 'telegram', title: 'Telegram семьи', operationProviders: ['telegram', 'filmobot'],
};

const telegramFields = {
  token: 'JARVIS_CRED_TELEGRAM__BOT_TOKEN',
  peer: 'JARVIS_CFG_TELEGRAM__FILMOBOT_ID',
  username: 'JARVIS_CFG_TELEGRAM__FILMOBOT_USERNAME',
} as const;

export class ConnectionResolver {
  private readonly env: NodeJS.ProcessEnv;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.env = env;
  }

  private resolve(name: string, kind: WorkflowEnvKind) {
    if (!workflowEnvReference(name, kind) || !Object.hasOwn(this.env, name)) return undefined;
    const value = this.env[name];
    return value?.trim() ? value : undefined;
  }

  catalog() {
    const entries = Object.keys(this.env).sort().flatMap(name => {
      const reference = workflowEnvReference(name);
      if (!reference) return [];
      const value = this.resolve(name, reference.kind);
      return [{ ...reference, present: value !== undefined,
        ...(reference.kind === 'CFG' && value !== undefined ? { value } : {}) }];
    });
    const diagnostics = Object.keys(this.env).sort()
      .filter(name => name.startsWith('JARVIS_') && !workflowEnvReference(name))
      .map(name => ({ name, expectedFormat: workflowFormat }));
    return { entries, diagnostics };
  }

  operationProviders(id: string): readonly string[] | undefined {
    return id === familyTelegram.id ? familyTelegram.operationProviders : undefined;
  }

  list() {
    const {id, provider, title}=familyTelegram;
    return [{
      id, provider, title,
      credential: { name: telegramFields.token, present: this.credential(telegramFields.token) !== undefined },
      settings: { peer: telegramFields.peer, username: telegramFields.username },
      ready: this.telegram() !== undefined,
    }];
  }

  setting(name: string) {
    return this.resolve(name, 'CFG');
  }

  // Called by server-side adapters using their configured credential slot.
  credential(name: string) {
    return this.resolve(name, 'CRED');
  }

  telegramPeer(id: string = familyTelegramConnection) {
    if (id !== familyTelegramConnection) return undefined;
    const peer = this.setting(telegramFields.peer);
    if (!peer || !/^[1-9]\d{0,15}$/.test(peer) || !Number.isSafeInteger(Number(peer))) return undefined;
    return { peer, username: this.setting(telegramFields.username) };
  }

  telegramToken() {
    const token = this.credential(telegramFields.token);
    return token && /^[1-9]\d*:[A-Za-z0-9_-]+$/.test(token) ? token : undefined;
  }

  telegram(id: string = familyTelegramConnection) {
    const destination = this.telegramPeer(id);
    const token = this.telegramToken();
    const bot = token?.split(':', 1)[0];
    if (!destination || !token || destination.peer === bot) return undefined;
    return { ...destination, token };
  }

  bearer(baseUrlEnv: string, tokenEnv: string) {
    const origin = this.setting(baseUrlEnv);
    const token = this.credential(tokenEnv);
    return origin && token ? { origin, token } : undefined;
  }
}
