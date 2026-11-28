import htm from '/htm.js';
import { WorkflowRun } from '/workflow-run.js';

const h=htm.bind(React.createElement);
const {useEffect,useState}=React;
const pretty=value=>JSON.stringify(value,null,2);
const emptyObject={type:'object',properties:{},required:[],additionalProperties:false};
const statusLabels={draft:'Черновик',published:'Опубликован',unpublished:'Не опубликован'};
const nativeVersion='jarvis.workflow/v2';

function initialConfig(block) {
  switch(block.type) {
    case 'ui.form': return {title:'Введите текст',fields:[{key:'text',label:'Текст',minLength:1}]};
    case 'ui.choice': return {title:'Выберите вариант'};
    case 'ui.result': return {title:'Готово'};
    case 'flow.switch': return {cases:[{port:'matched',equals:'Пример'}]};
    case 'flow.map':
    case 'flow.merge': return {schema:emptyObject};
    case 'wait.timer': return {timeoutMs:1000};
    default: return {};
  }
}

function contract(node, block, operation) {
  const config=node.config;
  if(operation)return operation;
  const outputs={...block.outputs};
  let input=block.input;
  if(node.type==='flow.switch')for(const item of config.cases??[])outputs[item.port]={title:item.port,schema:emptyObject};
  if(node.type==='wait.reply')Object.assign(outputs,config.outcomes);
  if(node.type==='ui.form')outputs.submit={...outputs.submit,schema:{properties:Object.fromEntries(
    (config.fields??[]).map(field=>[field.key,{type:'string'}]))}};
  if(node.type==='flow.map' || node.type==='flow.merge') {
    const port=node.type==='flow.map'?'mapped':'merged';
    input=config.schema??input;
    outputs[port]={...outputs[port],schema:input};
  }
  if(node.type==='flow.switch') input={properties:{value:{type:typeof config.cases?.[0]?.equals}}};
  return {...block,input,outputs};
}

function paths(schema, prefix=[]) {
  return Object.entries(schema?.properties??{}).flatMap(([name,field])=>{
    const path=[...prefix,name];
    return [{path,type:field.type},...paths(field,path)];
  });
}

function JsonField({label,value,apply}) {
  const [source,setSource]=useState(pretty(value));
  const [error,setError]=useState('');
  const current=pretty(value);
  useEffect(()=>{setSource(current);setError('');},[current]);
  return h`<div><label>${label}<textarea spellCheck="false" value=${source} onChange=${event=>{
    setSource(event.target.value);setError('');
  }}/></label>
    ${source!==current && h`<button type="button" className="secondary" onClick=${()=>{
      try{apply(JSON.parse(source));setError('');}catch(cause){setError(cause.message);}
    }}>Применить JSON</button>`}
    ${error && h`<p role="alert" className="error">${error}</p>`}</div>`;
}

function ScalarField({label,schema,value,onChange}) {
  if(schema.type==='boolean')return h`<label>${label}<select value=${value===undefined?'':String(value)} onChange=${event=>{
    const raw=event.target.value;onChange(raw===''?undefined:raw==='true');
  }}><option value="">Не задано</option><option value="true">Да</option><option value="false">Нет</option></select></label>`;
  if(schema.type==='integer' || schema.type==='number')
    return h`<label>${label}<input type="number" min=${schema.minimum} max=${schema.maximum} step=${schema.type==='integer'?1:'any'}
      value=${value??''} onChange=${event=>{const raw=event.target.value;onChange(raw===''?undefined:Number(raw));}}/></label>`;
  if(schema.type==='string')return h`<label>${label}<input value=${value??''} maxLength=${schema.maxLength} onChange=${event=>onChange(event.target.value)}/></label>`;
  return h`<${JsonField} label=${label} value=${value??null} apply=${onChange}/>`;
}

function Bindings({schema,values,update,available,settings,skipFields=false}) {
  const options=available.flatMap(({node,port,schema})=>paths(schema).map(field=>({...field,node,port})));
  return h`<div><h2>Входы</h2>${!skipFields && Object.entries(schema?.properties??{}).map(([name,field])=>{
    const value=values?.[name];
    const key=entry=>JSON.stringify([entry.node,entry.port,...entry.path]);
    const compatible=options.filter(entry=>!field.type || entry.type===field.type || field.type==='number' && entry.type==='integer');
    return h`<section className="binding" key=${name}><label>${name} · ${field.type}<select value=${value?.source??''} onChange=${event=>{
      const source=event.target.value;
      if(source==='literal')update(name,{source,value:field.type==='boolean'?false:field.type==='integer'||field.type==='number'?0:''});
      else if(source==='output' && compatible[0]) {
        const choice=compatible[0];update(name,{source,nodeId:choice.node,port:choice.port,path:choice.path});
      } else if(source==='setting' && settings[0])update(name,{source,name:settings[0].name});
      else update(name,undefined);
    }}><option value="">Не задано</option><option value="literal">Значение</option>
      ${compatible.length>0 && h`<option value="output">Выход шага</option>`}
      ${settings.length>0 && h`<option value="setting">Настройка</option>`}</select></label>
      ${value?.source==='literal' && h`<${ScalarField} label=${'Значение '+name} schema=${field} value=${value.value}
        onChange=${raw=>update(name,raw===undefined?undefined:{source:'literal',value:raw})}/>`}
      ${value?.source==='output' && h`<label>Поле для ${name}<select value=${key({node:value.nodeId,port:value.port,path:value.path})}
        onChange=${event=>{const entry=compatible.find(item=>key(item)===event.target.value);
          if(entry)update(name,{source:'output',nodeId:entry.node,port:entry.port,path:entry.path});}}>
        <option value="">Выберите поле</option>${compatible.map(entry=>h`<option key=${key(entry)} value=${key(entry)}>
          ${entry.node} · ${entry.port} · ${entry.path.join('.')}</option>`)}</select></label>`}
      ${value?.source==='setting' && h`<label>Настройка для ${name}<select value=${value.name} onChange=${event=>update(name,{source:'setting',name:event.target.value})}>
        ${settings.map(setting=>h`<option key=${setting.name}>${setting.name}</option>`)}</select></label>`}
    </section>`;
  })}</div>`;
}

function priorOutputs(nodeId, edges, schemas) {
  const byDestination=new Map();
  const memo=new Map();
  const visiting=new Set();
  for(const edge of edges) {
    if(!byDestination.has(edge.to.nodeId))byDestination.set(edge.to.nodeId,[]);
    byDestination.get(edge.to.nodeId).push(edge.from);
  }
  function visit(id) {
    if(visiting.has(id))return new Map();
    if(memo.has(id))return memo.get(id);
    visiting.add(id);
    const branches=(byDestination.get(id)??[]).map(from=>{
      const result=new Map(visit(from.nodeId));
      const schema=schemas.get(from.nodeId)?.outputs[from.port]?.schema;
      if(schema)result.set(from.nodeId+'/'+from.port,{node:from.nodeId,port:from.port,schema});
      return result;
    });
    const common=branches[0]??new Map();
    for(const [key] of common)if(branches.some(branch=>!branch.has(key)))common.delete(key);
    visiting.delete(id);
    memo.set(id,common);
    return common;
  }
  return visit(nodeId);
}

function downloadGraph(graph) {
  const url=URL.createObjectURL(new Blob([pretty(graph)],{type:'application/json'}));
  const link=document.createElement('a');
  link.href=url;link.download=graph.id+'.json';link.click();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
}

function withKey(object,key,value) {
  const next={...object};
  if(value===undefined)delete next[key];else next[key]=value;
  return next;
}

function FormFields({fields,update}) {
  function patch(index, key, value) {
    update(fields.map((field,i)=>i===index?withKey(field,key,value):field));
  }
  return h`<section><h2>Поля формы</h2>${fields.map((field,index)=>h`<div className="binding" key=${index}>
    <label>Ключ поля<input value=${field.key} onChange=${event=>patch(index,'key',event.target.value)}/></label>
    <label>Подпись поля<input value=${field.label} onChange=${event=>patch(index,'label',event.target.value)}/></label>
    ${['minLength','maxLength'].map((key,i)=>h`<${ScalarField} key=${key} label=${i?'Максимальная длина':'Минимальная длина'}
      schema=${{type:'integer',minimum:i?1:0}} value=${field[key]} onChange=${value=>patch(index,key,value)}/>`)}
    <label><input type="checkbox" checked=${field.trim??false} onChange=${event=>patch(index,'trim',event.target.checked)}/> Убрать пробелы по краям</label>
    <button className="editor-text" disabled=${fields.length===1} onClick=${()=>update(fields.filter((_,i)=>i!==index))}>Удалить поле</button>
  </div>`)}
  <button className="secondary" onClick=${()=>{
    let index=1;while(fields.some(field=>field.key==='field'+index))index++;
    update([...fields,{key:'field'+index,label:'Поле '+index}]);
  }}>Добавить поле</button></section>`;
}

function SwitchCases({cases,update}) {
  function patch(index,key,value) {
    update(cases.map((item,i)=>i===index?{...item,[key]:value}:item));
  }
  return h`<section><h2>Варианты</h2>${cases.map((item,index)=>h`<div className="binding" key=${index}>
    <label>Имя порта<input value=${item.port} onChange=${event=>patch(index,'port',event.target.value)}/></label>
    <${ScalarField} label=${'Значение ветки '+item.port} schema=${{type:typeof item.equals==='number'?'number':typeof item.equals}}
      value=${item.equals} onChange=${value=>patch(index,'equals',value??'')}/>
    <button className="editor-text" disabled=${cases.length===1} onClick=${()=>update(cases.filter((_,i)=>i!==index))}>Удалить вариант</button>
  </div>`)}
  <button className="secondary" onClick=${()=>{
    let index=1;while(cases.some(item=>item.port==='case'+index))index++;
    const value=cases[0]?.equals;
    update([...cases,{port:'case'+index,equals:typeof value==='number'?index:typeof value==='boolean'?!value:'Вариант '+index}]);
  }}>Добавить вариант</button></section>`;
}

export function PublicationRevisions({revisions,disabled,activate}) {
  return revisions.map(revision=>h`<div className="row" key=${revision.revision}>
    <span>Версия ${revision.revision} · ${revision.title}${revision.active?' · Активна':''}</span>
    ${!revision.active && h`<button className="secondary" disabled=${disabled} onClick=${()=>activate(revision.revision)}>
      Активировать версию ${revision.revision}</button>`}</div>`);
}

export function NativeWorkflowEditor({api,endpoint,record,graph,dirty,change,Canvas,busy,perform,announce,install,discard}) {
  const [selected,setSelected]=useState(graph.entry);
  const [palette,setPalette]=useState('ui.form@1');
  const [description,setDescription]=useState(record.description);
  const [revisions,setRevisions]=useState([]);
  const [connections,setConnections]=useState([]);
  const [settings,setSettings]=useState([]);
  const [fixtures,setFixtures]=useState({});
  const [fixtureChoices,setFixtureChoices]=useState({});
  const [test,setTest]=useState(null);
  const [zoom,setZoom]=useState(.8);
  const [linking,setLinking]=useState('');
  const blocks=new Map(record.blocks.map(block=>[block.type+'@'+block.version,block]));
  const operations=record.operations;
  const nodes=Array.isArray(graph.nodes)?graph.nodes:[];
  const edges=Array.isArray(graph.edges)?graph.edges:[];
  const node=nodes.find(item=>item.nodeId===selected);
  const contractFor=item=>{
    const block=blocks.get(item.type+'@'+item.version);
    if(!block)return {title:item.type,outputs:{}};
    const operation=item.type==='operation.call' && operations.find(op=>op.provider===item.config.provider &&
      op.operation===item.config.operation && op.version===item.config.operationVersion);
    return contract(item,block,operation);
  };
  const schemas=new Map(nodes.map(item=>[item.nodeId, contractFor(item)]));
  const block=node && blocks.get(node.type+'@'+node.version);
  const shape=node && schemas.get(node.nodeId);
  const connected=node && edges.filter(edge=>edge.from.nodeId===node.nodeId);
  const inputFields=node?[...priorOutputs(node.nodeId,edges,schemas).values()]:[];
  const dirtyMetadata=description!==record.description;
  const workingDirty=dirty || dirtyMetadata;
  const cursor=doc=>({revision:doc.revision,version:doc.version});
  const refreshRevisions=async()=>setRevisions(await api(endpoint+'/revisions'));
  useEffect(()=>{
    let live=true;
    Promise.all([api('connections'),api('credentials'),api(endpoint+'/revisions')]).then(([list,catalog,history])=>{
      if(!live)return;
      setConnections(list);setSettings(catalog.entries.filter(entry=>entry.kind==='CFG' && entry.present));setRevisions(history);
    },error=>{if(live)announce(error.message);});
    return ()=>{live=false;};
  },[api,endpoint]);
  useEffect(()=>{setDescription(record.description);},[record.description]);
  const canvasGraph={entry:graph.entry,nodes:nodes.map(item=>({
    id:item.nodeId, type:item.type, position:item.position, title:item.config.title??schemas.get(item.nodeId).title,
    on:Object.fromEntries(edges.filter(edge=>edge.from.nodeId===item.nodeId).map(edge=>[edge.from.port,edge.to.nodeId])),
  }))};
  function patchNode(id, update) {
    change(doc=>({...doc,nodes:doc.nodes.map(item=>item.nodeId===id?update(item):item)}));
  }
  function field(key,value) {
    patchNode(selected,item=>({...item,config:withKey(item.config,key,value)}));
  }
  function add() {
    const block=blocks.get(palette);
    if(!block)return;
    const prefix=block.type.split('.').at(-1);
    let index=1;
    while(nodes.some(item=>item.nodeId===prefix+index))index++;
    const nodeId=prefix+index;
    const position=node?[node.position[0],Math.min(100000,node.position[1]+120)]:[0,0];
    const added={nodeId,type:block.type,version:block.version,config:initialConfig(block),inputs:{},position};
    change(doc=>({...doc,entry:nodes.length===0 && block.entry?nodeId:doc.entry,nodes:[...doc.nodes,added]}));
    setSelected(nodeId);
  }
  function connect(port,target) {
    change(doc=>{
      const original=doc.edges.find(edge=>edge.from.nodeId===selected && edge.from.port===port);
      const edges=doc.edges.filter(edge=>edge.from.nodeId!==selected || edge.from.port!==port);
      const next={from:{nodeId:selected,port},to:{nodeId:target,port:'in'}};
      if(target)edges.push(original?.to.nodeId===target?original:next);
      return {...doc,edges};
    });
    setLinking('');
  }
  function remove() {
    if(!window.confirm('Удалить узел '+selected+' и его переходы?'))return;
    change(doc=>({...doc,entry:doc.entry===selected?'start':doc.entry,nodes:doc.nodes.filter(item=>item.nodeId!==selected),
      edges:doc.edges.filter(edge=>edge.from.nodeId!==selected && edge.to.nodeId!==selected)}));
    setSelected('');setLinking('');
  }
  async function save() {
    if(!workingDirty)return record;
    const next=await api(endpoint+'/draft',{...cursor(record),graph,description},'PUT');
    install(next);
    return next;
  }
  async function publish() {
    const saved=await save();
    const next=await api(endpoint+'/publish',cursor(saved));
    install(next);await refreshRevisions();announce('Опубликована версия '+next.publishedRevision+'.');
  }
  async function publication(route,revision) {
    const next=await api(endpoint+'/'+route,{publishedRevision:record.publishedRevision,
      ...(revision && {revision})});
    install(next);await refreshRevisions();
  }
  async function openFile(file) {
    if(file.size>500000)throw new Error('Слишком большой JSON.');
    const loaded=JSON.parse(await file.text());
    if(loaded?.schemaVersion!==nativeVersion || loaded.id!==graph.id || !Array.isArray(loaded.nodes) || !Array.isArray(loaded.edges) ||
      !loaded.nodes.every(item=>item && typeof item.nodeId==='string' && typeof item.type==='string' && Array.isArray(item.position) &&
        item.position.length===2 && item.position.every(Number.isFinite) && item.config && item.inputs) ||
      !loaded.edges.every(edge=>edge?.from && edge?.to))throw new Error('Выберите JSON этого нативного workflow.');
    change(()=>loaded);setSelected(loaded.entry);setLinking('');
  }
  function chooseOperation(value) {
    const operation=operations.find(op=>[op.provider,op.operation,op.version].join('/')===value);
    if(!operation)return;
    patchNode(selected,item=>({...item,connectionId:undefined,inputs:{},config:{
      provider:operation.provider,operation:operation.operation,operationVersion:operation.version,
    }}));
  }
  const operation=node?.type==='operation.call' && operations.find(op=>op.provider===node.config.provider &&
    op.operation===node.config.operation && op.version===node.config.operationVersion);
  const compatibleConnections=operation?connections.filter(connection=>operation.provider===connection.provider ||
    (connection.provider==='telegram' && operation.provider==='filmobot') ||
    operation.provider.startsWith(connection.provider+'.') ||
    operation.capabilities.some(capability=>capability.startsWith(connection.provider+'.'))):[];
  const selectedOperation=operation?[operation.provider,operation.operation,operation.version].join('/'):'';
  const outputEntries=node?[...new Set([...Object.keys(shape.outputs),...connected.map(edge=>edge.from.port)])]:[];
  return h`<div className="editor-body">
    <div className="graph-tools"><strong>${statusLabels[record.status]}</strong>
      ${record.publishedRevision!==null && h`<span>Активна версия ${record.publishedRevision}</span>`}
      ${record.hasDraft && h`<span>Есть черновик${record.base?' · база '+record.base:''}</span>`}
      ${workingDirty && h`<span>Есть несохранённые изменения</span>`}</div>
    <fieldset disabled=${busy} className="editor-body">
      <div className="graph-toolbar">
        <label>Название workflow<input value=${graph.title} maxLength="200" onChange=${event=>{
          const title=event.target.value;change(doc=>({...doc,title}));
        }}/></label>
        <label>Описание workflow<textarea value=${description} maxLength="2000" onChange=${event=>{
          setDescription(event.target.value);change(doc=>doc);
        }}/></label>
        <label>Входной узел<select value=${graph.entry} onChange=${event=>{
          const entry=event.target.value;change(doc=>({...doc,entry}));
        }}><option value="start">Выберите вход</option>
          ${nodes.filter(item=>blocks.get(item.type+'@'+item.version)?.entry).map(item=>h`<option key=${item.nodeId}>${item.nodeId}</option>`)}</select></label>
      </div>
      <div className="graph-tools">
        <label>Новый узел<select value=${palette} onChange=${event=>setPalette(event.target.value)}>
          ${record.blocks.map(item=>h`<option key=${item.type+'@'+item.version} value=${item.type+'@'+item.version}>${item.title} · v${item.version}</option>`)}</select></label>
        <button className="secondary" disabled=${nodes.length>=300} onClick=${add}>Добавить узел</button>
        <label>Масштаб<select value=${zoom} onChange=${event=>setZoom(Number(event.target.value))}>
          ${[.4,.6,.8,1].map(value=>h`<option key=${value} value=${value}>${Math.round(value*100)}%</option>`)}</select></label></div>
      ${linking && h`<p role="status">Выберите цель для ${selected} · ${linking} <button className="secondary" onClick=${()=>setLinking('')}>Отмена</button></p>`}
      ${nodes.length>0 && h`<${Canvas} graph=${canvasGraph} selected=${selected} select=${setSelected} disabled=${busy} zoom=${zoom}
        linking=${linking} connect=${id=>connect(linking,id)} outputs=${item=>Object.keys(schemas.get(item.id).outputs)}
        move=${(id,position)=>patchNode(id,item=>({...item,position}))}/>`}
      <div className="node-inspector"><label>Выбранный узел<select value=${node?.nodeId??''} onChange=${event=>{
        setSelected(event.target.value);setLinking('');
      }}><option value="">Выберите узел</option>
        ${nodes.map(item=>h`<option key=${item.nodeId} value=${item.nodeId}>${item.nodeId} · ${schemas.get(item.nodeId).title}</option>`)}</select></label>
        ${node && block && h`<div className="inspector-grid" key=${selected}><div className="node-params">
          ${node.type==='operation.call' && h`<label>Операция<select value=${selectedOperation} onChange=${event=>chooseOperation(event.target.value)}>
            <option value="">Выберите операцию</option>
            ${operations.map(op=>h`<option key=${[op.provider,op.operation,op.version].join('/')} value=${[op.provider,op.operation,op.version].join('/')}>
              ${op.title} · ${op.provider} · v${op.version}</option>`)}</select></label>`}
          ${operation && operation.connection!=='none' && h`<label>Подключение<select value=${node.connectionId??''}
            onChange=${event=>{const value=event.target.value;patchNode(selected,item=>withKey(item,'connectionId',value||undefined));}}>
            <option value="">Выберите подключение</option>
            ${compatibleConnections.map(connection=>h`<option key=${connection.id} value=${connection.id}>
              ${connection.title}${connection.ready?'':' · требуется настройка'}</option>`)}</select></label>`}
          ${node.type!=='operation.call' && Object.entries(block.configuration.properties).map(([key,schema])=>key==='fields' && node.type==='ui.form'
            ?h`<${FormFields} key=${key} fields=${node.config.fields??[]} update=${value=>field(key,value)}/>`
            :key==='cases' && node.type==='flow.switch'
              ?h`<${SwitchCases} key=${key} cases=${node.config.cases??[]} update=${value=>field(key,value)}/>`
              :h`<${ScalarField} key=${key} label=${block.fields[key]??key} schema=${schema} value=${node.config[key]} onChange=${value=>field(key,value)}/>`)}
          <${Bindings} schema=${shape.input} values=${node.inputs} available=${inputFields} settings=${settings} skipFields=${block.merge}
            update=${(key,value)=>patchNode(selected,item=>({...item,inputs:withKey(item.inputs,key,value)}))}/>
          <details><summary>Привязки и дополнительные параметры</summary>
            <${JsonField} label="Настройки блока (JSON)" value=${node.config} apply=${value=>patchNode(selected,item=>({...item,config:value}))}/>
            <${JsonField} label="Входы (JSON)" value=${node.inputs} apply=${value=>patchNode(selected,item=>({...item,inputs:value}))}/>
          </details></div>
          <div className="node-ports"><h2>Переходы</h2>${outputEntries.map(port=>h`<div className="port-row" key=${port}>
            <label>${shape.outputs[port]?.title??port}<select aria-label=${port} value=${connected.find(edge=>edge.from.port===port)?.to.nodeId??''}
              onChange=${event=>connect(port,event.target.value)}><option value="">Без связи</option>
              ${nodes.filter(item=>item.nodeId!==selected).map(item=>h`<option key=${item.nodeId}>${item.nodeId}</option>`)}</select></label>
            <button className="secondary" onClick=${()=>setLinking(port)}>На схеме</button>
            <ul>${paths(shape.outputs[port]?.schema).map(field=>h`<li key=${field.path.join('.')}>${field.path.join('.')} · ${field.type}</li>`)}</ul>
          </div>`)}
          ${block.merge && h`<${JsonField} label="Привязки входящих переходов (JSON)" value=${edges.filter(edge=>edge.to.nodeId===selected)}
            apply=${value=>{
              if(!Array.isArray(value) || value.some(edge=>edge?.to?.nodeId!==selected))throw new Error('Укажите переходы только к этому узлу.');
              change(doc=>({...doc,edges:[...doc.edges.filter(edge=>edge.to.nodeId!==selected),...value]}));
            }}/>`}
          <button className="editor-text" onClick=${remove}>Удалить узел</button></div>
        </div>`}</div>
      <div className="editor-save">
        <button className="secondary" disabled=${!workingDirty} onClick=${()=>perform(async()=>{await save();announce('Черновик сохранён.');})}>Сохранить черновик</button>
        <button className="secondary" onClick=${()=>perform(async()=>{await api(endpoint+'/validate',{...cursor(record),graph});announce('Граф прошёл проверку.');})}>Проверить граф</button>
        <button className="primary" disabled=${!workingDirty && !record.hasDraft} onClick=${()=>perform(publish)}>Опубликовать</button></div>
      <details className="editor-files"><summary>Файл, триггеры и версии</summary>
        <label>Загрузить JSON workflow<input type="file" accept=".json,application/json" onChange=${event=>{
          const file=event.target.files[0];event.target.value='';if(file && (!workingDirty || window.confirm('Заменить несохранённые изменения?')))perform(()=>openFile(file));
        }}/></label>
        <div className="graph-tools">
          <button className="secondary" onClick=${()=>downloadGraph(graph)}>Скачать JSON</button>
          <button className="secondary" onClick=${()=>{if(!workingDirty || window.confirm('Открыть сохранённый граф?'))perform(async()=>{
            const next=await api(endpoint);install(next);setDescription(next.description);
          });}}>Открыть актуальную версию</button>
          ${record.hasDraft && h`<button className="secondary" onClick=${()=>{if(window.confirm('Сбросить черновик?'))discard();}}>Сбросить черновик</button>`}
          ${record.publishedRevision!==null && h`<button className="secondary" disabled=${workingDirty}
            onClick=${()=>{if(window.confirm('Снять workflow с публикации?'))perform(()=>publication('unpublish'));}}>Снять с публикации</button>`}</div>
        <${JsonField} label="Триггеры (JSON)" value=${graph.triggers??[]} apply=${value=>change(doc=>({...doc,triggers:value}))}/>
        <${PublicationRevisions} revisions=${revisions} disabled=${workingDirty} activate=${revision=>perform(()=>publication('publish',revision))}/>
      </details>
      <section className="workflow-run"><h2>Пробный запуск</h2>
        <details><summary>Подставные ответы</summary>
          <${JsonField} label="Выходы операций (JSON)" value=${fixtures} apply=${setFixtures}/>
          <${JsonField} label="Варианты выбора (JSON)" value=${fixtureChoices} apply=${setFixtureChoices}/>
        </details>
        <button className="secondary" onClick=${()=>perform(async()=>{
          setTest(await api(endpoint+'/test-runs',{graph,fixtures,choices:fixtureChoices}));
        })}>Запустить пробу</button>
        ${test && h`<${WorkflowRun} key=${test.id} api=${api} initial=${test} showTrace=${true}/>`}
      </section>
    </fieldset>
  </div>`;
}
