import htm from '/htm.js';
import { WorkflowEditor } from '/editor.js';
const h = htm.bind(React.createElement);
const {useState,useEffect,useRef} = React;
const tg = window.Telegram?.WebApp;
const launch = 'https://t.me/assitant_ai_bot/JarvisApp';
const labels = {query:'Ожидает запроса',search:'Идёт поиск',found:'Идёт поиск',choose:'Выбор раздачи',enqueue:'Передаётся',submitted:'Передано',empty:'Ничего не найдено',cancelled:'Отменено',expired:'Выбор истёк',uncertain:'Требует сверки',failure:'Ошибка'};

const trackerIssues = {
  AWAITING_FILMOBOT:'Ожидаем ответ Filmobot.',
  FILMOBOT_COMMAND_REJECTED:'Telegram отклонил команду для Filmobot. Проверьте ID ботов и режим общения между ботами.',
  FILMOBOT_REPLY_ROUTE_UNAVAILABLE:'За время ожидания Jarvis не смог подключиться к очереди ответов Telegram.',
  FILMOBOT_SEARCH_NO_REPLY:'Filmobot не прислал результат. Проверьте подключение Telegram и обновление Filmobot.',
  FILMOBOT_SEARCH_UNAVAILABLE:'Filmobot тоже не смог получить выдачу RuTor.',
  RUTOR_RESET:'Соединение с RuTor оборвалось.',
  RUTOR_REFUSED:'Соединение с RuTor отклонено.',
  RUTOR_ROUTE:'Из Jarvis нет маршрута до RuTor.',
  RUTOR_DENIED:'Исходящее соединение с RuTor запрещено.',
  SEARCH_UNAVAILABLE:'Поиск не выполнен. В этом запуске причина не записана.',
  RUTOR_DNS:'DNS сервера не смог определить адрес RuTor.',
  RUTOR_TIMEOUT:'RuTor не ответил вовремя.',
  RUTOR_NETWORK:'Сервер Jarvis не смог получить ответ от RuTor.',
  RUTOR_RESPONSE:'RuTor вернул страницу, которую Jarvis не смог прочитать.',
  RUTOR_TLS:'Не удалось установить защищённое соединение с RuTor.',
  RUTOR_REDIRECT:'RuTor перенаправил запрос на неподдерживаемый адрес.'
};
function outcomeText(code) {
  if (!code) return 'Ответ не получен';
  if (code==='success') return 'Успешно';
  if (Object.hasOwn(trackerIssues,code)) return trackerIssues[code];
  const status=/^RUTOR_HTTP_(\d{3})$/.exec(code);
  return status ? 'RuTor вернул HTTP '+status[1] : code;
}

function WorkflowForm({run, busy, enabled, submit}) {
  const [values,setValues]=useState({});
  function value(field) {
    const raw=Object.hasOwn(values,field.key)?values[field.key]:'';
    return field.trim?raw.trim():raw;
  }
  const valid=run.fields.every(field=>{
    const size=Array.from(value(field)).length;
    return size>=(field.minLength??0) && size<=(field.maxLength??Infinity);
  });
  const cinema=run.fields.length===1 && run.fields[0].key==='query';
  return h`<section className="panel"><h1>${run.title}</h1><form onSubmit=${e=>{
    e.preventDefault();
    if(valid && enabled && !busy)submit(Object.fromEntries(run.fields.map(f=>[f.key,value(f)])));
  }}>
    ${run.fields.map(f=>h`<label key=${f.key}>${f.label}<input type=${cinema?'search':'text'} placeholder=${cinema?'Например, Солярис':''}
      value=${Object.hasOwn(values,f.key)?values[f.key]:''} onChange=${e=>{const text=e.target.value;setValues(v=>({...v,[f.key]:text}));}}/></label>`)}
    <button className="primary" disabled=${busy || !enabled || !valid}>${cinema?'Найти раздачи':'Продолжить'}</button></form></section>`;
}

function ConnectionCheck({api}) {
  const [id,setId]=useState(null);
  const [report,setReport]=useState(null);
  const [starting,setStarting]=useState(false);
  const [error,setError]=useState('');
  const [copied,setCopied]=useState(false);
  const locked=useRef(false);
  async function start() {
    if(locked.current)return;
    locked.current=true;setStarting(true);setError('');setCopied(false);setReport(null);setId(null);
    try {setId((await api('cinema/ping',{})).id);}
    catch(e){setError(e.message);}
    finally{locked.current=false;setStarting(false);}
  }
  useEffect(()=>{
    if(!id)return;
    let live=true,timer;
    const until=Date.now()+85000;
    async function read(){
      try {
        const r=await api('cinema/ping/'+id);
        if(!live)return;
        setReport(r);setError('');
        if(r.expired || [r.app,r.worker].every(s=>['ok','failed'].includes(s)))return;
      } catch(e){if(live)setError(e.message);}
      if(live && Date.now()<until)timer=setTimeout(read,750);
      else if(live){setId(null);setError('Связь с Jarvis потеряна. Можно повторить проверку.');}
    }
    read();
    return ()=>{live=false;clearTimeout(timer);};
  },[id]);
  const states={queued:'ожидает запуска',running:'проверяется',ok:'связь подтверждена',failed:'обнаружена проблема'};
  const status=s=>report?.expired && ['running','queued'].includes(s)?'нет результата за 75 с':states[s];
  const active=starting || (id && (!report || (!report.expired && [report.app,report.worker].some(s=>['running','queued'].includes(s)))));
  const lines=report?.events.map(e=>new Date(e.at).toLocaleTimeString('ru-RU')+'  '+e.side+' · '+e.message)??[];
  return h`<section className="connection"><button className="secondary" onClick=${start} disabled=${active}>${active?'Проверяем связь…':report?'Проверить связь ещё раз':'Проверить связь'}</button>
    ${(starting||id) && h`<div className="panel"><h2>Диагностика связи</h2>
      <p role="status">${report?'app · '+status(report.app)+' / worker · '+status(report.worker):'Запрашиваем свежую проверку у Jarvis…'}</p>
      ${report && h`<p>Начало в ${new Date(report.started).toLocaleTimeString('ru-RU')}. Маршруты видны до шлюза контейнера. VPN и правила маршрутизации хоста могут находиться за ним.</p>`}
      <ol className="probe-log" role="log">${lines.map((line,i)=>h`<li key=${i}>${line}</li>`)}</ol>
      ${lines.length>0 && navigator.clipboard && h`<button className="secondary" onClick=${async()=>{
        try{await navigator.clipboard.writeText(['Проверка '+id,...lines].join('\n'));setCopied(true);}
        catch{setError('Доступ к буферу закрыт. Текст журнала можно выделить вручную.');}
      }}>${copied?'Скопировано':'Скопировать журнал'}</button>`}</div>`}
      ${error && h`<p role="alert">${error}</p>`}</section>`;
}

function App() {
  const [token,setToken] = useState('');
  const [webAccess,setWebAccess] = useState(null);
  const [authError,setAuthError] = useState('');
  const [error,setError] = useState('');
  const [run,setRun] = useState(null);
  const [recent,setRecent] = useState(null);
  const [cinema,setCinema]=useState(null);
  const cinemaEnabled=cinema?.enabled;
  const [canEdit,setCanEdit]=useState(false);
  const [editing,setEditing]=useState(false);
  const [busy,setBusy] = useState(false);
  const [journal,setJournal] = useState(null);
  const [expired,setExpired] = useState(false);
  const [slow,setSlow] = useState(false);
  const lock = useRef(false);

  async function api(path, data) {
    const headers = token ? {Authorization:token==='Jarvis-Web'?token:'Bearer '+token} : {};
    const init = {headers};
    if (data !== undefined) {
      headers['Content-Type']='application/json';
      init.method='POST';
      init.body=JSON.stringify(data);
    }
    const res = await fetch('/api/'+path,init);
    const result = await res.json().catch(()=>null);
    if (!res.ok) {
      const message=result?.error ?? 'Ошибка запроса';
      if (res.status === 401 || (res.status === 403 && !path.startsWith('workflows'))) setAuthError(message);
      throw new Error('HTTP '+res.status+' · '+message);
    }
    if(result===null)throw new Error('Сервер вернул некорректный ответ.');
    return result;
  }
  useEffect(() => {
    tg?.ready(); tg?.expand();
    const theme = () => { document.documentElement.dataset.theme=tg?.colorScheme ?? 'dark'; };
    theme(); tg?.onEvent('themeChanged',theme);
    if (!tg?.initData) {
      api('web-access').then(info=>{
        setWebAccess(info);
        if (info.canEnter) setToken('Jarvis-Web');
        else setAuthError('Откройте приложение из Telegram.');
      }).catch(e=>setAuthError(e.message));
    }
    else {
      const launchHash = new URLSearchParams(tg.initData).get('hash');
      let cached;
      try { cached=JSON.parse(sessionStorage.getItem('jarvis.session')); } catch {}
      if(launchHash && cached?.hash===launchHash && cached.until>Date.now()) setToken(cached.token);
      else api('session',{initData:tg.initData}).then(r=>{
        try { sessionStorage.setItem('jarvis.session',JSON.stringify({hash:launchHash,token:r.token,until:Date.now()+3590000})); } catch {}
        setToken(r.token);
      }).catch(e=>setAuthError(e.message));
    }
    return () => tg?.offEvent('themeChanged',theme);
  },[]);
  useEffect(() => {
    if (!token || run) return;
    let live=true,timer;
    async function refresh() {
      try {
        const rows=await api('runs');
        if(!live)return;
        setRecent(rows);
        if(!rows.some(row=>row.status==='ready'))return;
      } catch(e){if(live)setError(e.message);}
      if(live)timer=setTimeout(refresh,5000);
    }
    refresh();
    return ()=>{live=false;clearTimeout(timer);};
  },[token,run?.id]);
  useEffect(()=>{
    if(!token)return;
    let live=true,timer;
    async function check(){
      let status;
      try {status=await api('cinema');}
      catch {status={enabled:false,canSend:false,message:'Не удалось узнать состояние кино. Повторяем проверку…'};}
      if(!live)return;
      setCinema(status);
      if(!status.canSend)timer=setTimeout(check,15000);
    }
    check();
    return ()=>{live=false;clearTimeout(timer);};
  },[token]);
  useEffect(()=>{
    if(!token || run || editing)return;
    let live=true;
    api('me').then(profile=>{if(live)setCanEdit(profile.canEdit===true);})
      .catch(()=>{if(live)setCanEdit(false);});
    return ()=>{live=false;};
  },[token,run?.id,editing]);
  useEffect(() => {
    if (!run || run.status!=='ready') return;
    let live=true, timer;
    async function poll() {
      try {
        const state=await api('runs/'+run.id);
        if (!live) return;
        setRun(state); setError('');
        if (state.status!=='ready') return;
      } catch(e){ if(live)setError(e.message); }
      if(live) timer=setTimeout(poll,1000);
    }
    timer=setTimeout(poll,250);
    return ()=>{live=false;clearTimeout(timer);};
  },[run?.id,run?.status,token]);

  useEffect(()=>{
    setSlow(false);
    if(run?.status!=='ready') return;
    const timer=setTimeout(()=>setSlow(true),20000);
    return ()=>clearTimeout(timer);
  },[run?.id,run?.step,run?.status]);
  useEffect(()=>{
    setExpired(false);
    if(!run?.choices || !run.expiresAt) return;
    let live=true, timer;
    async function refresh() {
      setExpired(true);
      try {
        const state=await api('runs/'+run.id);
        if(!live)return;
        setRun(state);
        if(!state.choices)return;
      } catch(e){if(live)setError(e.message);}
      if(live)timer=setTimeout(refresh,2000);
    }
    timer=setTimeout(refresh,Math.max(0,Date.parse(run.expiresAt)-Date.now()));
    return ()=>{live=false;clearTimeout(timer);};
  },[run?.id,run?.step,run?.expiresAt]);

  function home() {
    setRun(null); setJournal(null); setError(''); setRecent(null);
  }
  useEffect(()=>{
    if(!tg?.BackButton || !run) return;
    const back=()=>{if(!lock.current)home();};
    tg.BackButton.show(); tg.BackButton.onClick(back);
    return ()=>{tg.BackButton.offClick(back);tg.BackButton.hide();};
  },[run?.id]);

  async function doAction(fn) {
    if(lock.current)return;
    lock.current=true;setBusy(true);setError('');
    try {await fn();} catch(e){setError(e.message || 'Ошибка соединения');}
    finally{lock.current=false;setBusy(false);}
  }
  const open = id => doAction(async()=>{setRun(await api(id?'runs/'+id:'runs',id?undefined:{}));setJournal(null);});
  const act = (event,data={}) => doAction(async()=>setRun(await api('runs/'+run.id+'/actions',{step:run.step,event,data})));
  const button = (text,fn,secondary=false)=>h`<button disabled=${busy} className=${secondary?'secondary':'primary'} onClick=${fn}>${text}</button>`;
  const check=h`<${ConnectionCheck} api=${api}/>`;
  const connection=webAccess && h`<details className="web-connection"><summary>IP для проверки доступа · ${webAccess.clientIp??'не определён'}</summary>
    <p>Адрес соединения с Jarvis · ${webAccess.peerIp??'не определён'}</p>
    ${webAccess.forwarded.length>0 && h`<p>X-Forwarded-For от прокси · ${webAccess.forwarded.join(' → ')}</p>`}
    ${webAccess.realIp && h`<p>X-Real-IP от прокси · ${webAccess.realIp}</p>`}
    <p>${webAccess.trustedProxy?'Jarvis проверяет IP по цепочке доверенных прокси.':'Для доступа Jarvis использует адрес соединения.'}</p></details>`;
  let content;
  if(authError) content=h`<section className="panel"><h1>Доступ к Jarvis</h1><p role="alert">${authError}</p><a className="primary" href=${launch}>Открыть в Telegram</a></section>`;
  else if(!token) content=h`<p role="status">Проверяем доступ…</p>`;
  else if(editing) content=h`<${WorkflowEditor} api=${api} leave=${()=>setEditing(false)} telegram=${tg}/>`;
  else if(!run) content=h`<section className="feature">
      <div className="feature-copy"><h1>Кино</h1><p>${!cinema?'Проверяем доступность поиска…':cinema.canSend?'Найти фильм и передать раздачу в uTorrent.':cinemaEnabled?'Поиск раздач по названию фильма.':'Поиск недоступен.'}</p>
      <button className="primary" disabled=${busy || !cinemaEnabled} onClick=${()=>open()}>Найти фильм</button></div>
      <img className="robot" src="/robot.jpg" alt="" /></section>
    ${cinema?.message && h`<p className="cinema-status" role="status">${cinema.message}</p>`}
    ${check}
    ${canEdit && h`<button className="editor-entry" onClick=${()=>setEditing(true)}><span aria-hidden="true">⑂</span><strong>Редактор workflow</strong><b aria-hidden="true">→</b></button>`}
    <section className="recent"><h2>Последние запуски</h2>
    ${recent===null ? h`<p role="status">Загружаем историю…</p>` : !recent.length ? h`<p>Здесь появятся ваши поиски и квитанции.</p>` : recent.map(r=>h`
      <button key=${r.id} disabled=${busy} className="row" onClick=${()=>open(r.id)}>
        <span><strong>${r.query}</strong><small>${new Date(r.createdAt).toLocaleString('ru-RU',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'})}</small></span>
        <span className="tag">${labels[r.step] ?? 'В работе'}</span></button>`)}</section>`;
  else if(run.fields) content=h`<${WorkflowForm} key=${run.id+':'+run.step} run=${run} busy=${busy} enabled=${cinemaEnabled} submit=${data=>act('submit',data)}/>`;
  else if(run.choices) content=h`<section className="panel"><h1>${run.title}</h1>
    <p>${expired?'Время выбора истекло. Обновляем статус…':cinema?.message ?? (run.executor==='filmobot'?'Раздачи нашёл Filmobot. Выбери одну для передачи в uTorrent.':'Выбранный файл .torrent будет передан в uTorrent.')}</p>
    ${run.choices.map(c=>h`<button key=${c.value} className="row" disabled=${busy || expired || !cinema?.canSend} onClick=${()=>act('select',{value:c.value})}>
      <span><strong>${c.label}</strong><small>${Object.entries(c.details).map(([k,v])=>k==='size'?v:k==='seeds'?'Сиды '+v:k+' '+v).join(' · ')}</small></span><span aria-hidden="true">→</span></button>`)}
    ${button('Отменить выбор',()=>act('cancel'),true)}</section>`;
  else if(run.status==='done') content=h`<section className="panel result">
    ${run.receipt && h`<span aria-hidden="true" className="check">✓</span>`}
    <h1>${run.title}</h1>${run.receipt && h`<p>Квитанция</p><code data-testid="receipt">${run.receipt}</code>`}
    <div className="actions">${cinemaEnabled && button('Новый поиск',()=>open())}
    ${button('Журнал запуска',()=>doAction(async()=>setJournal(await api('runs/'+run.id+'/history'))),true)}</div>
    ${journal && h`<ul>${journal.map(j=>h`<li key=${j.request}>${j.operation==='searchReleases'?'Поиск раздач':j.operation} · ${outcomeText(j.outcome)}
      ${j.outcome==='FILMOBOT_REPLY_ROUTE_UNAVAILABLE' && !cinema?.canSend && cinema?.message && h`<p>${cinema.checkedAt?'Фоновая проверка в '+new Date(cinema.checkedAt).toLocaleTimeString('ru-RU')+'. ':''}${cinema.message}</p>`}
      ${j.detail && h`<details><summary>Ответ трекера</summary>${j.detail.split('\n').map(line=>h`<p key=${line}>${line}</p>`)}</details>`}</li>`)}</ul>`}</section>`;
  else content=h`<section className="panel" role="status"><h1>${run.step==='enqueue'?'Передаём раздачу…':run.executor==='filmobot'
    ? run.queued?'Запрос в очереди Filmobot':run.telegramAccepted?'Ждём результат от Filmobot…':'Отправляем запрос Filmobot…'
    :'Ищем раздачи…'}</h1>
    <div className="run-progress" role="progressbar" aria-label="Выполнение операции" />
    ${run.executor==='filmobot' && h`<p>${run.queued?'Jarvis ждёт подключения до '+new Date(run.deadline).toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'})+'. Повторно вводить название не нужно.':run.telegramAccepted?'Telegram принял команду.':'Подтверждение от Telegram ещё не получено.'}</p>`}
    ${slow && h`<p>Результат можно открыть позже в истории.</p>`}</section>`;
  return h`<main className=${editing?'editor-main':''}><header><span className="brand"><i aria-hidden="true"></i>Jarvis</span>
    ${run && button('На главную',home,true)}</header>${content}
    ${token && !authError && !editing && run && check}
    ${!editing && !run && connection}
    ${error && !authError && h`<p className="error" role="alert">${error}</p>`}</main>`;
}
ReactDOM.createRoot(document.getElementById('root')).render(h`<${App}/>`);
