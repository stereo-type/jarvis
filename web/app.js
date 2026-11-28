import htm from '/htm.js';
import { WorkflowEditor } from '/editor.js';
import { Access, UserDirectory } from '/account.js';
import { WorkflowForm, WorkflowRun, runStatus } from '/workflow-run.js';
const h = htm.bind(React.createElement);
const {useState,useEffect,useRef} = React;
const tg = window.Telegram?.WebApp;
const cinemaId = 'cinema.search-and-download';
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

function ConnectionCheck({api,buildCommit}) {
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
    <p className="build-commit">Коммит Jarvis · ${buildCommit ? h`<code title=${buildCommit}>${buildCommit.slice(0,12)}</code>` : 'не указан в сборке'}</p>
    ${(starting||id) && h`<div className="panel"><h2>Диагностика связи</h2>
      <p role="status">${report?'app · '+status(report.app)+' / worker · '+status(report.worker):'Запрашиваем свежую проверку у Jarvis…'}</p>
      ${report && h`<p>Начало в ${new Date(report.started).toLocaleTimeString('ru-RU')}. Маршруты видны до шлюза контейнера. VPN и правила маршрутизации хоста могут находиться за ним.</p>`}
      <ol className="probe-log" role="log">${lines.map((line,i)=>h`<li key=${i}>${line}</li>`)}</ol>
      ${lines.length>0 && navigator.clipboard && h`<button className="secondary" onClick=${async()=>{
        try{await navigator.clipboard.writeText(['Проверка '+id,'Коммит Jarvis · '+(buildCommit || 'не указан в сборке'),...lines].join('\n'));setCopied(true);}
        catch{setError('Доступ к буферу закрыт. Текст журнала можно выделить вручную.');}
      }}>${copied?'Скопировано':'Скопировать журнал'}</button>`}</div>`}
      ${error && h`<p role="alert">${error}</p>`}</section>`;
}

function App({profile, api, logout}) {
  const [page,setPage] = useState('home');
  const [error,setError] = useState('');
  const [run,setRun] = useState(null);
  const [familyRun,setFamilyRun] = useState(null);
  const [catalog,setCatalog] = useState(null);
  const [familyRuns,setFamilyRuns] = useState(null);
  const [filter,setFilter] = useState('');
  const [catalogError,setCatalogError] = useState('');
  const familyStarts=useRef(new Map());
  const [recent,setRecent] = useState(null);
  const [cinema,setCinema]=useState(null);
  const cinemaEnabled=cinema?.enabled;
  const admin=profile.role==='admin';
  const editing=page==='editor';
  const [busy,setBusy] = useState(false);
  const [journal,setJournal] = useState(null);
  const [expired,setExpired] = useState(false);
  const [slow,setSlow] = useState(false);
  const lock = useRef(false);

  useEffect(()=>{
    if(page!=='home' && page!=='runs')return;
    let live=true;
    api('workflows').then(rows=>{
      if(live){setCatalog(rows);setCatalogError('');}
    },cause=>{if(live)setCatalogError(cause.message);});
    return ()=>{live=false;};
  },[page,api]);
  useEffect(()=>{
    if(page!=='runs' || familyRun)return;
    let live=true;
    api('runs?'+new URLSearchParams({limit:'20',...(filter && {workflow:filter})})).then(rows=>{
      if(live){setFamilyRuns(rows);setError('');}
    },cause=>{if(live)setError(cause.message);});
    return ()=>{live=false;};
  },[page,filter,familyRun,api]);

  useEffect(() => {
    if (page!=='cinema' || run) return;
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
  },[page,run?.id,api]);
  useEffect(()=>{
    if(page!=='cinema')return;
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
  },[page,api]);
  useEffect(() => {
    if (!run || run.type || run.status!=='ready') return;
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
  },[run?.id,run?.status,api]);

  useEffect(()=>{
    setSlow(false);
    if(run?.type || run?.status!=='ready') return;
    const timer=setTimeout(()=>setSlow(true),20000);
    return ()=>clearTimeout(timer);
  },[run?.id,run?.step,run?.status]);
  useEffect(()=>{
    setExpired(false);
    if(run?.type || !run?.choices || !run.expiresAt) return;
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

  function navigate(next) {
    if(next==='home')setCatalog(null);
    setRun(null); setFamilyRun(null); setFamilyRuns(null); setJournal(null); setError(''); setRecent(null); setPage(next);
  }
  useEffect(()=>{
    if(!tg?.initData || !tg.BackButton || page==='home' || editing) return;
    const back=()=>{if(!lock.current)navigate(run?'cinema':familyRun?'runs':'home');};
    tg.BackButton.show(); tg.BackButton.onClick(back);
    return ()=>{tg.BackButton.offClick(back);tg.BackButton.hide();};
  },[run?.id,familyRun?.id,page]);

  async function doAction(fn) {
    if(lock.current)return;
    lock.current=true;setBusy(true);setError('');
    try {await fn();} catch(e){setError(e.message || 'Ошибка соединения');}
    finally{lock.current=false;setBusy(false);}
  }
  async function createRun(workflow) {
    const pending=familyStarts.current;
    if(!pending.has(workflow))pending.set(workflow,crypto.randomUUID());
    const next=await api('workflows/'+encodeURIComponent(workflow)+'/runs',{requestId:pending.get(workflow)});
    pending.delete(workflow);
    return next;
  }
  const open = id => doAction(async()=>{
    const next=id ? await api('runs/'+id) : cinemaCard?.schemaVersion==='jarvis.workflow/v2'
      ? await createRun(cinemaId) : await api('runs',{});
    setRun(next);
    setJournal(null);
  });
  const startFamily = workflow => doAction(async()=>{
    const next=await createRun(workflow);
    setFilter(workflow);
    navigate('runs');
    setFamilyRun(next);
  });
  const openFamily = id => doAction(async()=>{
    const next=await api('runs/'+id);
    if(next.workflow===cinemaId) {
      navigate('cinema');
      setRun(next);
    } else setFamilyRun(next);
  });
  const loadMore = () => doAction(async()=>{
    const next=await api('runs?'+new URLSearchParams({limit:'20',after:familyRuns.next,...(filter && {workflow:filter})}));
    setFamilyRuns({runs:[...familyRuns.runs,...next.runs],next:next.next});
  });
  const act = (event,data={}) => doAction(async()=>setRun(await api('runs/'+run.id+'/actions',{step:run.step,event,data})));
  const button = (text,fn,secondary=false)=>h`<button disabled=${busy} className=${secondary?'secondary':'primary'} onClick=${fn}>${text}</button>`;
  const cinemaCard=catalog?.find(item=>item.id===cinemaId);
  const check=admin && h`<${ConnectionCheck} api=${api} buildCommit=${profile.buildCommit}/>`;
  let content;
  if(admin && editing) content=h`<${WorkflowEditor} api=${api} leave=${()=>navigate('home')} telegram=${tg?.initData?tg:null}/>`;
  else if(admin && page==='users') content=h`<${UserDirectory} api=${api}/>`;
  else if(page==='home') content=h`
    ${catalog?.filter(item=>item.id!==cinemaId).map(item=>h`<section className="panel" key=${item.id}>
      <h2>${item.title}</h2>${item.description && h`<p>${item.description}</p>`}<p>Версия ${item.revision}</p>
      <button className="primary" disabled=${busy} onClick=${()=>startFamily(item.id)}>Запустить ${item.title}</button></section>`)}
    ${cinemaCard && h`<section className="feature">
      <div className="feature-copy"><h1>${cinemaCard.title}</h1><p>${cinemaCard.description || 'Поиск фильмов и передача раздач в uTorrent.'}</p>
      <p>Версия ${cinemaCard.revision}</p>
      <button className="primary cinema-entry" onClick=${()=>navigate('cinema')}>Открыть Кино</button></div>
      <img className="robot" src="/robot.jpg" alt="" /></section>`}
    ${catalog===null && !catalogError && h`<p role="status">Загружаем сценарии…</p>`}
    ${catalog?.length===0 && h`<p>Опубликованных сценариев пока нет.</p>`}
    ${catalogError && h`<p role="alert" className="error">${catalogError}</p>`}
    <button className="editor-entry" onClick=${()=>{setFilter('');navigate('runs');}}><strong>Мои запуски</strong><b aria-hidden="true">→</b></button>
    ${check}
    ${admin && h`<button className="editor-entry" onClick=${()=>navigate('editor')}><span aria-hidden="true">⑂</span><strong>Редактор workflow</strong><b aria-hidden="true">→</b></button>
      <button className="editor-entry" onClick=${()=>navigate('users')}><strong>Пользователи</strong><b aria-hidden="true">→</b></button>`}`;
  else if(page==='runs' && familyRun) content=h`<${WorkflowRun} key=${familyRun.id} initial=${familyRun} api=${api}/>`;
  else if(page==='runs') content=h`<section className="recent"><h1>Мои запуски</h1>
    <label>Сценарий<select value=${filter} disabled=${busy} onChange=${event=>{setFamilyRuns(null);setFilter(event.target.value);}}>
      <option value="">Все сценарии</option>
      ${(catalog??[]).map(item=>h`<option key=${item.id} value=${item.id}>${item.title}</option>`)}</select></label>
    ${familyRuns===null?h`<p role="status">Загружаем историю…</p>`:!familyRuns.runs.length?h`<p>Запусков пока нет.</p>`:
      familyRuns.runs.map(item=>h`<button key=${item.id} disabled=${busy} className="row" onClick=${()=>openFamily(item.id)}>
        <span><strong>${item.title ?? catalog?.find(workflow=>workflow.id===item.workflow)?.title ?? item.workflow}</strong>
          <small>Версия ${item.revision} · ${new Date(item.createdAt).toLocaleString('ru-RU')}</small></span>
        <span className="tag">${runStatus[item.status] ?? item.status}</span></button>`)}
    ${familyRuns?.next && button('Загрузить ещё',loadMore,true)}
  </section>`;
  else if(!run) content=h`<section className="feature">
      <div className="feature-copy"><h1>Кино</h1><p>${!cinema?'Проверяем доступность поиска…':cinema.canSend?'Найти фильм и передать раздачу в uTorrent.':cinemaEnabled?'Поиск раздач по названию фильма.':'Поиск недоступен.'}</p>
      <button className="primary" disabled=${busy || !cinemaEnabled} onClick=${()=>open()}>Найти фильм</button></div>
      <img className="robot" src="/robot.jpg" alt="" /></section>
    ${cinema?.message && h`<p className="cinema-status" role="status">${cinema.message}</p>`}
    ${check}
    <section className="recent"><h2>Последние запуски</h2>
    ${recent===null ? h`<p role="status">Загружаем историю…</p>` : !recent.length ? h`<p>Здесь появятся ваши поиски и квитанции.</p>` : recent.map(r=>h`
      <button key=${r.id} disabled=${busy} className="row" onClick=${()=>open(r.id)}>
        <span><strong>${r.query}</strong><small>${new Date(r.createdAt).toLocaleString('ru-RU',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'})}</small></span>
        <span className="tag">${labels[r.step] ?? 'В работе'}</span></button>`)}</section>`;
  else if(run.type) content=h`<${WorkflowRun} key=${run.id} initial=${run} api=${api} cinema=${true}
    formEnabled=${cinemaEnabled} selectionEnabled=${Boolean(cinema?.canSend)} selectionMessage=${cinema?.message} />
    ${cinemaEnabled && button('Новый поиск',()=>open(),true)}`;
  else if(run.fields) content=h`<${WorkflowForm} key=${run.id+':'+run.step} run=${run} busy=${busy} enabled=${cinemaEnabled} cinema=${run.fields.length===1 && run.fields[0].key==='query'} submit=${data=>act('submit',data)}/>`;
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
    <nav aria-label="Навигация Jarvis">
      ${familyRun && button('К запускам',()=>navigate('runs'),true)}
      ${run && button('К поискам',()=>navigate('cinema'),true)}
      ${page!=='home' && !editing && button('На главную',()=>navigate('home'),true)}
      ${logout && !editing && button('Выйти',()=>doAction(logout),true)}
    </nav></header>${content}
    ${run?.status==='ready' && check}
    ${error && h`<p className="error" role="alert">${error}</p>`}</main>`;
}
ReactDOM.createRoot(document.getElementById('root')).render(
  h`<${Access} telegram=${tg} render=${(profile,api,logout)=>h`<${App} key=${profile.telegramUserId} profile=${profile} api=${api} logout=${logout}/>`}/>`
);
