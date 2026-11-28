import htm from '/htm.js';

const h = htm.bind(React.createElement);
const {useEffect, useRef, useState} = React;

export const runStatus = {waiting:'Ожидает', ready:'В работе', done:'Завершён'};

export function WorkflowForm({run, busy, enabled, submit, cinema = false}) {
  const [values,setValues]=useState({});
  const value=field=>{
    const raw=Object.hasOwn(values,field.key)?values[field.key]:'';
    return field.trim?raw.trim():raw;
  };
  const valid=run.fields.every(field=>{
    const size=Array.from(value(field)).length;
    return size>=(field.minLength??0) && size<=(field.maxLength??Infinity);
  });
  return h`<section className="panel"><h1>${run.title}</h1><form onSubmit=${event=>{
    event.preventDefault();
    if(valid && enabled && !busy)submit(Object.fromEntries(run.fields.map(field=>[field.key,value(field)])));
  }}>
    ${run.fields.map(field=>h`<label key=${field.key}>${field.label}<input type=${cinema?'search':'text'} placeholder=${cinema?'Например, Солярис':''}
      value=${Object.hasOwn(values,field.key)?values[field.key]:''} onChange=${event=>{
        const text=event.target.value;
        setValues(previous=>({...previous,[field.key]:text}));
      }}/></label>`)}
    <button className="primary" disabled=${busy || !enabled || !valid}>${cinema?'Найти раздачи':'Продолжить'}</button>
  </form></section>`;
}

export function WorkflowRun({api, initial, showTrace = false, cinema = false, formEnabled = true, selectionEnabled = true, selectionMessage}) {
  const [run,setRun]=useState(initial);
  const [trace,setTrace]=useState(null);
  const [showJournal,setShowJournal]=useState(showTrace);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const locked=useRef(false);
  const path='runs/'+encodeURIComponent(run.id);
  const interactive=run.status==='waiting' && (run.fields || run.choices);

  useEffect(()=>{
    if(run.status==='done' || (interactive && !run.expiresAt))return;
    let live=true,timer;
    async function refresh() {
      if(locked.current) {
        timer=setTimeout(refresh,500);
        return;
      }
      try {
        const next=await api(path);
        if(!live || locked.current)return;
        setRun(next);
        setError('');
        if(next.status==='done' || next.step!==run.step || next.stepId!==run.stepId || next.status!==run.status) return;
      } catch(cause) {
        if(live)setError(cause.message);
      }
      if(live)timer=setTimeout(refresh,1000);
    }
    timer=setTimeout(refresh,interactive?1000:250);
    return ()=>{live=false;clearTimeout(timer);};
  },[api,path,run.step,run.stepId,run.status,run.expiresAt,Boolean(interactive),busy]);

  useEffect(()=>{
    if(!showJournal)return;
    let live=true;
    api(path+'/history').then(rows=>{if(live)setTrace(rows);},cause=>{if(live)setError(cause.message);});
    return ()=>{live=false;};
  },[api,path,showJournal,run.step,run.stepId,run.status]);

  async function act(event, data={}) {
    if(locked.current)return;
    locked.current=true;
    setBusy(true);
    setError('');
    try {
      setRun(await api(path+'/actions',{step:run.step,event,data,
        ...(run.stepId && {stepId:run.stepId})}));
    } catch(cause) {setError(cause.message);}
    finally {locked.current=false;setBusy(false);}
  }

  const expired=run.expiresAt && Date.parse(run.expiresAt)<=Date.now();
  const date=run.expiresAt && new Date(run.expiresAt).toLocaleTimeString('ru-RU');
  const key=run.stepId ?? run.step;
  let content;
  if(run.status==='waiting' && run.fields)
    content=h`<${WorkflowForm} key=${key} run=${run} busy=${busy} enabled=${formEnabled} cinema=${cinema} submit=${data=>act('submit',data)}/>`;
  else if(run.status==='waiting' && run.choices) content=h`<section className="panel">
    <h1>${run.title}</h1>
    ${date && h`<p role="status">${expired?'Время выбора истекло. Обновляем статус…':'Выбор доступен до '+date}</p>`}
    ${!selectionEnabled && selectionMessage && h`<p role="status">${selectionMessage}</p>`}
    ${run.choices.map(choice=>h`<button key=${choice.value} className="row" disabled=${busy || expired || !selectionEnabled} onClick=${()=>act('select',{value:choice.value})}>
      <span><strong>${choice.label}</strong>${choice.details && h`<small>${Object.entries(choice.details).map(([name,value])=>name+': '+String(value)).join(' · ')}</small>`}</span>
    </button>`)}
    <button className="secondary" disabled=${busy || expired} onClick=${()=>act('cancel')}>Отменить выбор</button>
  </section>`;
  else if(run.status==='done') content=h`<section className="panel result"><h1>${run.title ?? 'Запуск завершён'}</h1>
    ${run.message && h`<p>${run.message}</p>`}
    ${run.failure && h`<p role="alert">${run.failure}</p>`}
    ${run.receipt && h`<p>Квитанция</p><code data-testid="native-receipt">${run.receipt}</code>`}</section>`;
  else {
    const transportStatus=run.transport?.status;
    const heading=transportStatus==='queued' || transportStatus==='sending' ? 'Отправляем запрос Filmobot'
      : transportStatus==='awaiting' ? 'Ждём ответ от Filmobot'
      : transportStatus==='uncertain' ? 'Уточняем результат передачи'
      : run.status==='waiting' ? 'Ожидаем ответа' : 'Выполняется';
    content=h`<section className="panel" role="status"><h1>${heading}</h1>
    <p>${run.type ?? run.step}${date?' · до '+date:''}</p><div className="run-progress" role="progressbar" aria-label="Выполнение операции"/></section>`;
  }

  return h`<div className="workflow-run"><p>${run.mode==='test'?'Пробный запуск':'Версия '+run.revision}</p>${content}
    ${error && h`<p role="alert" className="error">${error}</p>`}
    ${!showJournal && h`<button className="secondary" onClick=${()=>setShowJournal(true)}>Журнал запуска</button>`}
    ${showJournal && h`<section><h2>Журнал запуска</h2>
      ${trace===null?h`<p role="status">Загружаем журнал…</p>`:trace.length===0?h`<p>Шаги ещё не выполнены.</p>`:
        h`<ol aria-label="Журнал узлов" className="run-trace">${trace.map(row=>h`<li key=${row.request}>
          ${row.step} · ${row.outcome ?? 'В работе'}${row.finished?' · '+Math.max(0,Date.parse(row.finished)-Date.parse(row.started))+' мс':''}
          ${row.detail && h`<p>${row.detail}</p>`}
          ${(row.input || row.output) && h`<details><summary>Данные шага</summary>
            ${row.input && h`<p>Вход</p><pre>${JSON.stringify(row.input,null,2)}</pre>`}
            ${row.output && h`<p>Выход</p><pre>${JSON.stringify(row.output,null,2)}</pre>`}</details>`}
        </li>`)}</ol>`}
    </section>`}
  </div>`;
}
