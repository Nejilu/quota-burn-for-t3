import React,{useState} from 'react';
import {atLimit,conversationChoices,goalProfiles,primaryInstance,toggleProfile} from './accounts.mjs';
import {AccountLines} from './conversations';
import {Badge,Button,date,Empty,Field,Icon,relative,Row} from './ui';

export const whenLabels:Row={now:'As soon as quota is available',plan:'Following the weekly plan of its account',campaign:'Only during a campaign'};
const effort=(options:Row[]=[])=>options.find(o=>/effort/i.test(o.id))?.value;
export const isPersistent=(options:Row[]=[])=>effort(options)==='persistent';
export const isRunning=(g:Row)=>!!(g.runState||g.live);

function status(g:Row):[string,string]{
  const s=g.runState||g.live?.status,hold=g.live?.hold;
  if(s==='held')return [hold?.pause==='manual'?'Paused':'Waiting for quota','amber'];
  if(s==='running'||s==='prepared')return [g.live?.pausing?'Pausing…':'Running','green'];
  if(s)return [({interrupting:'Stopping',unknown:'Needs review','waiting-approval':'Approval required','waiting-input':'Input required'} as Row)[s]||s,'amber'];
  if(g.state==='ready')return ['Waiting','green'];
  if(g.state==='blocked')return ['Needs attention','amber'];
  if(g.state==='completed')return ['Completed','neutral'];
  return /limit/.test(g.reason||'')?['Stopped at the limit','amber']:[g.lastRunAt||g.origin==='t3'?'Stopped':'Not started','neutral'];
}

export function GoalsPage({state,busy,run,command,confirm,setModal,setPage}:any){
  const rank=(g:Row)=>isRunning(g)?0:g.state==='ready'?1:g.state==='blocked'?2:3,goals:Row[]=[...state.projects].sort((a:Row,b:Row)=>rank(a)-rank(b)),done=goals.filter(g=>g.state==='completed'&&!isRunning(g));
  const card=(g:Row)=><GoalCard key={g.id} {...{g,state,busy,run,command,confirm,setModal,setPage}}/>;
  return <>{goals.length?<>{goals.length>done.length&&<div className="project-grid">{goals.filter(g=>!done.includes(g)).map(card)}</div>}
    {done.length>0&&<details className="finished" open={done.length===goals.length}><summary>Completed ({done.length})</summary><div className="project-grid">{done.map(card)}</div></details>}</>
    :<Empty title="No goals" action={<Button kind="primary" icon="plus" onClick={()=>setModal({type:'project'})}>New goal</Button>}>Conversations that use /goal or persistent effort in T3 appear here by themselves.</Empty>}</>;
}

function GoalCard({g,state,busy,run,command,confirm,setModal,setPage}:any){
  const [label,tone]=status(g),live=g.live&&!g.runState?g.live:null,ready=g.state==='ready';
  const threadId=live?.threadId||g.threadIds?.[0],hold=(action:string,message:string)=>run(`/holds/${encodeURIComponent(live.threadId)}/${action}`,'POST',{},message);
  const activate=()=>{
    const off=state.settings.mode!=='active',other=state.projects.find((p:Row)=>p.state==='ready'&&p.id!==g.id),campaigns=state.campaigns.filter((c:Row)=>c.enabled&&!['completed','paused'].includes(c.status)).length;
    // The goal first: automation never starts with the previous one.
    const go=async()=>{await command(`/projects/${g.id}/resume`,'POST',{},off?'':'Goal active.');if(off)await command('/settings','PUT',{...state.settings,mode:'active'},'Goal active, automation on.');};
    const notes=[off&&`Automation is off and will be turned on.${campaigns?' Your campaigns can start too.':''}`,other&&`« ${other.name} » is active and will be paused.`].filter(Boolean);
    notes.length?confirm(live?'Keep this goal going?':'Start this goal?',[...notes,live&&'The turn in progress is not interrupted.'].filter(Boolean).join(' '),go):go().catch(()=>{});
  };
  const deactivate=()=>run(`/projects/${g.id}/pause`,'POST',{},live?'Quotaburn will not restart this goal.':'Goal paused.');
  const waiting=ready&&!isRunning(g)?g.waiting:null;
  return <div className={`panel project-card goal-card ${g.state==='blocked'&&!isRunning(g)?'needs-attention':''}`}>
    <div className="line-between"><div className="project-icon"><Icon name="target"/></div><Badge tone={tone}>{label}</Badge></div>
    <h2>{threadId?<a href={`${state.connection.origin}/${encodeURIComponent(g.t3ProjectId)}/${encodeURIComponent(threadId)}`} target="_blank" rel="noreferrer" title="View in T3">{g.name}</a>:g.name}</h2>
    <p className="goal-preview">{g.goal}</p>
    <div className="project-meta"><span>{g.kind==='persistent'?'Persistent':'/goal'}</span>{g.origin==='t3'&&<span>Started in T3</span>}<span>{g.model}{g.kind!=='persistent'&&effort(g.options)?` · ${effort(g.options)}`:''}</span><span>{state.t3Projects.find((x:Row)=>x.id===g.t3ProjectId)?.title||g.workspaceRoot}</span></div>
    <AccountLines state={state} ids={g.instanceIds} running={isRunning(g)}/>
    {live?.hold&&<p className="project-reason">{live.hold.reason}{live.hold.until&&live.hold.pause!=='manual'?` Continues in ${relative(live.hold.until)}, at ${date(live.hold.until,true)}.`:''}</p>}
    {waiting&&<p className="project-reason">{waiting.reason}{waiting.until?` Next: ${date(waiting.until,true)}.`:''}{waiting.automation&&<> <button className="text-button" onClick={activate}>Turn it on</button></>}</p>}
    {!isRunning(g)&&!waiting&&g.reason&&<p className="project-reason">{g.reason}</p>}
    {(isRunning(g)||ready)&&<p className="goal-rule">{atLimit(state,g.instanceIds,ready)} <button className="text-button" onClick={()=>setPage('accounts')}>Limits</button></p>}
    {live?<label className="keep-going"><input type="checkbox" checked={ready} disabled={busy} onChange={()=>ready?deactivate():activate()}/><span><b>Keep going until it is done</b><small>{ready?`Quotaburn continues it after a stop at a limit. ${whenLabels[g.when||'plan']}.`:'If it stops at a limit, Quotaburn does not restart it.'}</small></span></label>:!isRunning(g)&&g.state!=='completed'&&<p className="goal-rule">{whenLabels[g.when||'plan']}.</p>}
    <div className="card-actions">
      {live?live.hold?<Button kind="primary" icon="play" disabled={busy} onClick={()=>hold('release','Goal resumed.')}>Resume</Button>:live.pausing?<Button disabled={busy} onClick={()=>hold('release','Pause cancelled.')}>Cancel pause</Button>:<Button icon="pause" disabled={busy} onClick={()=>hold('pause','Pause requested.')}>Pause</Button>
        :g.runState||ready?<Button icon="pause" disabled={busy||g.runState==='interrupting'} onClick={deactivate}>Pause</Button>
        :<Button kind="primary" icon="play" disabled={busy} onClick={activate}>{g.lastRunAt||g.origin==='t3'?'Continue':'Start'}</Button>}
      {g.origin!=='t3'&&!isRunning(g)&&!ready&&<Button icon="play" disabled={busy} title="One turn in a separate conversation" onClick={()=>confirm('Run a real turn?',`« ${g.name} » will use the model ${g.model} and account quota, in a separate conversation. The goal itself does not start.`,()=>command(`/projects/${g.id}/run`,'POST',{},'Turn sent to T3.'))}>Test one turn</Button>}
      <button className="icon-button" aria-label={`Edit ${g.name}`} title="Edit" onClick={()=>setModal({type:'project',item:g})}><Icon name="edit" size={17}/></button>
      {!g.runState&&<button className="icon-button" aria-label={`Remove ${g.name}`} title="Remove" onClick={()=>confirm('Remove this goal?','It disappears from Quotaburn. The T3 conversation and its files are kept, and a running turn continues.',()=>command(`/projects/${g.id}`,'DELETE',{},'Goal removed.'),true)}><Icon name="trash" size={17}/></button>}
    </div></div>;
}

const optionsForModel=(model:any,from:Row[]=[])=>(model?.options||[]).map((d:any)=>{const kept=from.find(o=>o.id===d.id)?.value;return {id:d.id,value:kept!==undefined&&(d.type!=='select'||d.options?.some((o:any)=>o.id===kept))?kept:d.options?.some((o:any)=>o.id==='low')?'low':d.currentValue??d.options?.find((o:any)=>o.isDefault)?.id??d.options?.[0]?.id??false};});
function When({value,onChange}:any){return <Field label="When to run" hint={value==='campaign'?'Nothing runs until a campaign includes this goal.':value==='plan'?'The weekly plan is set in Accounts & limits.':undefined}><select value={value} onChange={e=>onChange(e.target.value)}>{Object.entries(whenLabels).map(([id,label])=><option key={id} value={id}>{label as string}</option>)}</select></Field>;}

export function GoalForm({state,item,busy,save}:any){
  const first=primaryInstance(state.accounts[0]);
  const[v,setV]=useState<Row>(item?{when:'plan',...item}:{name:'',t3ProjectId:state.t3Projects[0]?.id||'',goal:'',instanceIds:first?[first.id]:[],model:first?.models[0]?.id||'',options:optionsForModel(first?.models[0]),runtimeMode:'approval-required',maxTurns:0,maxMinutes:0,existingThreadId:'',when:'now'});
  const set=(key:string,value:any)=>setV(p=>({...p,[key]:value})),instances=state.accounts.flatMap((a:any)=>a.instances),find=(id:string)=>instances.find((i:any)=>i.id===id);
  const models=(find(v.instanceIds[0])?.models||[]).filter((m:any)=>v.instanceIds.every((id:string)=>find(id)?.models.some((x:any)=>x.id===m.id))),model=models.find((m:any)=>m.id===v.model),chosen=state.t3Threads.find((t:Row)=>t.id===v.existingThreadId);
  const submit=(e:React.FormEvent)=>{e.preventDefault();save(v).catch(()=>{});};
  if(item?.origin==='t3')return <form onSubmit={submit}><h2 id="modal-title">{item.name}</h2><p className="modal-description">The text, model and permissions follow the T3 conversation.</p><When value={v.when} onChange={(x:string)=>set('when',x)}/><div className="modal-actions"><Button type="submit" disabled={busy} kind="primary">Save</Button></div></form>;
  // A conversation brings its folder, account, model and permissions with it.
  const pick=(id:string)=>{const t=state.t3Threads.find((t:Row)=>t.id===id);if(!t){set('existingThreadId','');return;}
    const m=find(t.instanceId)?.models.find((m:any)=>m.id===t.model);setV(p=>({...p,existingThreadId:id,name:p.name||t.title.slice(0,100),t3ProjectId:t.projectId,instanceIds:[t.instanceId],model:m?.id||'',options:optionsForModel(m,t.options),runtimeMode:t.runtimeMode||p.runtimeMode}));};
  const accounts=(profile:any,checked:boolean)=>{const ids:string[]=toggleProfile(state.accounts,v.instanceIds,profile,checked),common=(find(ids[0])?.models||[]).filter((m:any)=>ids.every(id=>find(id)?.models.some((x:any)=>x.id===m.id))),next=common.find((m:any)=>m.id===v.model)||common[0];setV(p=>({...p,instanceIds:ids,existingThreadId:'',model:next?.id||'',options:optionsForModel(next,p.options)}));};
  return <form onSubmit={submit}><h2 id="modal-title">{item?'Edit goal':'New goal'}</h2>
    <Field label="Conversation" hint={chosen?.busy?'This conversation is running. The goal starts when its current answer ends.':undefined}><select value={v.existingThreadId||''} onChange={e=>pick(e.target.value)}><option value="">New conversation</option>{conversationChoices(state,item).map((g:any)=><optgroup key={g.id} label={g.title}>{g.items.map((t:any)=><option key={t.id} value={t.id} disabled={t.taken}>{t.title}{t.taken?' · already in Goals':t.busy?' · running':''}</option>)}</optgroup>)}</select></Field>
    <div className="form-grid"><Field label="Goal name"><input required maxLength={100} value={v.name} onChange={e=>set('name',e.target.value)} placeholder="e.g. Improve the project tests"/></Field><Field label="T3 folder"><select required value={v.t3ProjectId} onChange={e=>setV(p=>({...p,t3ProjectId:e.target.value,existingThreadId:''}))}><option value="">Choose a T3 project</option>{state.t3Projects.map((p:any)=><option key={p.id} value={p.id}>{p.title}</option>)}</select></Field></div>
    <Field label="Goal and boundaries"><textarea required rows={4} value={v.goal} onChange={e=>set('goal',e.target.value)} placeholder="Goal, scope, and constraints"/></Field>
    <div className="form-grid"><Field label="Account"><div className="check-list">{goalProfiles(state.accounts).map((profile:any)=><label key={profile.key}><input type="checkbox" disabled={!profile.instance} checked={profile.ids.some((id:string)=>v.instanceIds.includes(id))} onChange={e=>accounts(profile,e.target.checked)}/>{profile.label}</label>)}</div></Field>
      <Field label="Model"><select required value={v.model} onChange={e=>{const m=models.find((m:any)=>m.id===e.target.value);setV(p=>({...p,model:e.target.value,options:optionsForModel(m,p.options)}));}}>{models.map((m:any)=><option key={m.id} value={m.id}>{m.name}</option>)}</select></Field>
      {model?.options.map((d:any)=><Field key={d.id} label={d.label==='Reasoning'?'Reasoning effort':d.label==='Service Tier'?'Speed':d.label} hint={/effort/i.test(d.id)?isPersistent(v.options)?'The model works on its own until it is done, without /goal.':'Sent as /goal.':undefined}>{d.type==='select'?<select value={v.options.find((o:any)=>o.id===d.id)?.value??d.currentValue??d.options[0]?.id} onChange={e=>set('options',[...v.options.filter((o:any)=>o.id!==d.id),{id:d.id,value:e.target.value}])}>{d.options.map((o:any)=><option key={o.id} value={o.id}>{o.label}</option>)}</select>:<input type="checkbox" checked={!!v.options.find((o:any)=>o.id===d.id)?.value} onChange={e=>set('options',[...v.options.filter((o:any)=>o.id!==d.id),{id:d.id,value:e.target.checked}])}/>}</Field>)}
      <Field label="Permissions"><select value={v.runtimeMode} onChange={e=>set('runtimeMode',e.target.value)}><option value="approval-required">Supervised · approvals in T3</option><option value="auto-accept-edits">Auto-accept edits</option><option value="auto">Automatic</option><option value="full-access">Full access</option></select></Field><When value={v.when} onChange={(x:string)=>set('when',x)}/></div>
    <details className="advanced"><summary>Optional limits</summary><div className="form-grid"><Field label="Maximum turns (optional)"><input type="number" min={1} max={100000} placeholder="Unlimited" value={v.maxTurns||''} onChange={e=>set('maxTurns',e.target.value===''?0:+e.target.value)}/></Field><Field label="Maximum minutes per turn (optional)"><input type="number" min={1} placeholder="Unlimited" value={v.maxMinutes||''} onChange={e=>set('maxMinutes',e.target.value===''?0:+e.target.value)}/></Field></div></details>
    <div className="modal-actions"><Button type="submit" disabled={busy||!v.instanceIds.length||!models.length} kind="primary">Save goal</Button></div></form>;
}
