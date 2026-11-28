import htm from '/htm.js';

const h = htm.bind(React.createElement);
const { useEffect, useRef, useState } = React;
const cacheKey = 'jarvis.session';

async function request(path, data, token, method = data === undefined ? "GET" : "POST") {
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  const init = { method, headers, credentials: token ? 'omit' : 'same-origin', mode: 'same-origin' };
  if (data !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(data);
  }
  const response = await fetch('/api/' + path, init);
  if (response.status === 204) return;
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(body?.error || 'Ошибка запроса · HTTP ' + response.status);
    error.status = response.status;
    throw error;
  }
  if (body === null) throw new Error('Сервер вернул некорректный ответ.');
  return body;
}

async function telegramSession(initData) {
  const hash = new URLSearchParams(initData).get('hash');
  let cached;
  try { cached = JSON.parse(sessionStorage.getItem(cacheKey)); } catch {}
  if (hash && cached?.hash === hash && cached.until > Date.now() && cached.token) {
    try { return { token: cached.token, profile: await request('me', undefined, cached.token) }; }
    catch (error) { if (error.status !== 401) throw error; }
  }
  const { token } = await request('session', { initData });
  const profile = await request('me', undefined, token);
  try { sessionStorage.setItem(cacheKey, JSON.stringify({ hash, token, until: Date.now() + 3590000 })); } catch {}
  return { token, profile };
}

function Login({ onLogin, message }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    const { login, password } = event.currentTarget.elements;
    setBusy(true);
    setError('');
    try {
      await request('login', { login: login.value.trim(), password: password.value });
      password.value = '';
      onLogin({ profile: await request('me') });
    } catch (cause) {
      password.value = '';
      setError(cause.message);
    } finally { setBusy(false); }
  }
  return h`<section className="panel login"><h1>Вход в Jarvis</h1>
    <form onSubmit=${submit}>
      <label>Логин (Telegram ID)<input name="login" type="text" inputMode="numeric" pattern="[1-9][0-9]*" autoComplete="username" required /></label>
      <label>Пароль<input name="password" type="password" autoComplete="current-password" required /></label>
      <button className="primary" disabled=${busy}>${busy ? 'Входим…' : 'Войти'}</button>
    </form>
    ${(error || message) && h`<p className="error" role="alert">${error || message}</p>`}
    <a className="secondary" href="https://t.me/assitant_ai_bot/JarvisApp">Открыть в Telegram</a>
  </section>`;
}

export function Access({ telegram, render }) {
  const [session, setSession] = useState(null);
  const [checking, setChecking] = useState(true);
  const [message, setMessage] = useState('');
  const current = useRef(null);
  const changes = useRef(null);
  function install(next, reason = '') {
    current.current = next;
    setSession(next);
    setMessage(reason);
  }
  useEffect(() => {
    let live = true;
    let revision = 0;
    telegram?.ready();
    telegram?.expand();
    const theme = () => { document.documentElement.dataset.theme = telegram?.colorScheme ?? 'dark'; };
    theme();
    telegram?.onEvent('themeChanged', theme);
    async function resume() {
      const version = ++revision;
      const active = () => live && version === revision;
      try {
        const next = telegram?.initData
          ? await telegramSession(telegram.initData)
          : { profile: await request('me') };
        if (active()) install(next);
      } catch (error) {
        if (active()) install(null, !telegram?.initData && error.status === 401 ? '' : error.message);
      } finally { if (active()) setChecking(false); }
    }
    if (!telegram?.initData && typeof BroadcastChannel !== 'undefined') {
      changes.current = new BroadcastChannel('jarvis.browser-session');
      changes.current.onmessage = () => {
        install(null);
        setChecking(true);
        resume();
      };
    }
    resume();
    return () => {
      live = false;
      changes.current?.close();
      changes.current = null;
      telegram?.offEvent('themeChanged', theme);
    };
  }, [telegram]);
  if (session) {
    async function api(path, data, method) {
      if (current.current !== session) throw new Error('Сеанс завершён.');
      try { return await request(path, data, session.token, method); }
      catch (error) {
        if (error.status === 401 && current.current === session) install(null, error.message);
        throw error;
      }
    }
    async function logout() {
      await api('logout', {});
      if (current.current === session) {
        install(null);
        changes.current?.postMessage('changed');
      }
    }
    return render(session.profile, api, session.token ? null : logout);
  }
  return h`<main><header><span className="brand"><i aria-hidden="true"></i>Jarvis</span></header>
    ${checking ? h`<p role="status">Проверяем доступ…</p>`
      : telegram?.initData ? h`<section className="panel"><h1>Доступ к Jarvis</h1><p role="alert">${message}</p>
          <a className="primary" href="https://t.me/assitant_ai_bot/JarvisApp">Открыть в Telegram</a></section>`
      : h`<${Login} onLogin=${next => {
          install(next);
          changes.current?.postMessage('changed');
        }} message=${message}/>`}</main>`;
}

function UserRow({ user, api }) {
  const [hasPassword, setHasPassword] = useState(user.hasPassword);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  async function save(event) {
    event.preventDefault();
    if (busy) return;
    const input = event.currentTarget.elements.password;
    setBusy(true);
    setMessage('');
    setError('');
    try {
      await api('users/' + encodeURIComponent(user.telegramUserId) + '/password', { password: input.value });
      input.value = '';
      setHasPassword(true);
      setMessage('Пароль сохранён');
    } catch (cause) { setError(cause.message); }
    finally { setBusy(false); }
  }
  const loginText = useRef(null);
  const [copyMessage, setCopyMessage] = useState('');
  async function copyLogin() {
    try {
      await navigator.clipboard.writeText(user.login);
      setCopyMessage('Логин скопирован');
    } catch {
      const range = document.createRange();
      range.selectNodeContents(loginText.current);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      setCopyMessage('Скопируйте выделенный логин вручную.');
    }
  }
  return h`<li className="panel account-row">
    ${user.displayName && h`<h2><bdi>${user.displayName}</bdi></h2>`}
    <div className="account-login"><span>Telegram ID · <code ref=${loginText}>${user.login}</code></span>
      <button className="secondary" type="button" onClick=${copyLogin}>Скопировать логин</button></div>
    ${copyMessage && h`<p role="status">${copyMessage}</p>`}
    <p>${user.role === 'admin' ? 'Администратор' : 'Пользователь'} · ${hasPassword ? 'Пароль задан' : 'Пароль не задан'}</p>
    ${user.role === 'user' && h`<form onSubmit=${save}>
      <label>Новый пароль<input name="password" type="password" autoComplete="new-password" minLength="12" maxLength="128" required /></label>
      <small>От 12 до 128 символов</small>
      <button className="secondary" disabled=${busy}>${busy ? 'Сохраняем…' : 'Сохранить пароль'}</button>
    </form>`}
    ${message && h`<p role="status">${message}</p>`}
    ${error && h`<p className="error" role="alert">${error}</p>`}
  </li>`;
}

export function UserDirectory({ api }) {
  const [users, setUsers] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    api('users').then(rows => { if (live) setUsers(rows); })
      .catch(cause => { if (live) setError(cause.message); });
    return () => { live = false; };
  }, [api]);
  return h`<section><h1>Пользователи</h1>
    ${error ? h`<p className="error" role="alert">${error}</p>`
      : users === null ? h`<p role="status">Загружаем пользователей…</p>`
      : users.length ? h`<ul className="accounts">${users.map(user => h`<${UserRow} key=${user.telegramUserId} user=${user} api=${api}/>`)}</ul>`
      : h`<p>Пользователей пока нет.</p>`}
  </section>`;
}
