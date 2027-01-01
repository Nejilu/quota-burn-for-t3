import React,{useState} from 'react';
import {accountLabel,project,threadAccount} from './accounts.mjs';
import {accountProblem,Badge,date,Empty,Icon,pct,relative,remaining,Row} from './ui';

const HOUR=3600000,PAST=24*HOUR,AHEAD=5.25*HOUR;
const clock=(t:number)=>new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/Paris',hour:'2-digit',minute:'2-digit'}).format(t);
const elapsed=(from:any,now:number)=>{const m=Math.max(0,Math.round((now-Date.parse(from))/60000));return m>=60?`${Math.floor(m/60)} h ${m%60} min`:`${m} min`;};

// One account per line: its quotas, what runs on it, and its 5-hour quota over the last day.
export function Overview({state}:any){
  const[at,setAt]=useState<number|null>(null);
  if(!state.accounts.length)return <Empty title="Connect an account in T3" icon="grid"/>;
  const now=Date.parse(state.now),x=(t:number)=>(t-now+PAST)/(PAST+AHEAD)*100;
  const ticks=Array.from({length:30},(_,i)=>Math.ceil((now-PAST)/HOUR)*HOUR+i*HOUR).filter(t=>t<=now+AHEAD&&+clock(t).slice(0,2)%6===0);
  const point=(e:React.PointerEvent)=>{const box=e.currentTarget.getBoundingClientRect();setAt(now-PAST+(e.clientX-box.left)/box.width*(PAST+AHEAD));};
  return <section className="panel board" style={{maxHeight:state.accounts.length*190+76}}>
    <div className="board-row board-head"><span/><span/><span>5-hour quota left</span></div>
    {state.accounts.map((a:Row)=><Line key={a.id} {...{a,state,now,x,ticks,at}} events={{onPointerMove:point,onPointerDown:point,onPointerLeave:()=>setAt(null)}}/>)}
    <div className="board-row board-axis"><span/><span/><div>{at===null?<>{ticks.filter(t=>Math.abs(t-now)>2*HOUR).map(t=><time key={t} style={{left:`${x(t)}%`}}>{clock(t)}</time>)}<time className="now" style={{left:`${x(now)}%`}}>Now</time></>:<time className="now" style={{left:`${Math.min(97,Math.max(3,x(at)))}%`}}>{clock(at)}</time>}</div></div>
  </section>;
}

function Line({a,state,now,x,ticks,at,events}:any){
  const mine=(id:string)=>threadAccount(state,id)===a.id,problem=a.policy.paused?'Account paused':accountProblem(a);
  const held=(state.holds||[]).filter((h:Row)=>h.accountId===a.id),running=state.t3Threads.filter((t:Row)=>t.busy&&mine(t.instanceId)&&!held.some((h:Row)=>h.threadId===t.id));
  const next=state.projects.filter((g:Row)=>g.state==='ready'&&!g.live&&!g.runState&&g.instanceIds.some(mine));
  const campaigns=state.campaigns.filter((c:Row)=>c.enabled&&!['completed','paused'].includes(c.status)&&c.accountIds.includes(a.id));
  const work=[...held.map((h:Row)=>({id:h.threadId,project:h.projectId,title:h.title,tone:'amber',note:h.pause==='manual'?'Paused':h.until?`Resumes in ${relative(h.until)}`:'On hold'})),
    ...running.map((t:Row)=>({id:t.id,project:t.projectId,title:t.title,tone:t.needs?'amber':'green',note:t.needs||(t.since?elapsed(t.since,now):'')})),
    ...next.map((g:Row)=>({title:g.name,tone:'',note:a.decision?.shouldRun?'Starts soon':a.decision?.nextAt?date(a.decision.nextAt,true):'Waiting'})),
    ...campaigns.map((c:Row)=>({title:c.name,tone:'',note:c.mode!=='immediate'&&Date.parse(c.startsAt)>now?date(c.startsAt,true):'Campaign'}))];
  const inUse=Object.values(state.profiles||{}).some((p:any)=>p.using===a.id);
  return <div className="board-row">
    <div className="board-name"><div className="line-between"><h3>{accountLabel(a,state.accounts)}</h3>{problem?<Badge tone="amber">{problem}</Badge>:inUse&&<Badge tone="green">In use</Badge>}</div>
      {work.slice(0,3).map((w:Row,i:number)=><p key={w.id||i}><i className={w.tone}/>{w.id?<a href={`${state.connection.origin}/${encodeURIComponent(w.project||'quota-burn')}/${encodeURIComponent(w.id)}`} target="_blank" rel="noreferrer">{w.title}</a>:<span>{w.title}</span>}<small>{w.note}</small></p>)}{work.length>3&&<p><small>+{work.length-3}</small></p>}</div>
    <div className="board-levels">{(a.session||!a.weekly)&&<Level label="5-hour" window={a.session} reserve={a.policy.sessionReserve}/>}<Level label="Weekly" window={a.weekly} reserve={a.policy.weeklyReserve}/></div>
    <History {...{a,now,x,ticks,at,events}} busy={running.length>0}/>
  </div>;
}

function Level({label,window,reserve}:any){const r=remaining(window);return <div className="level"><span>{label}</span><strong>{pct(r==null?null:Math.round(r))}</strong><small title={window?.resetsAt?`Resets ${date(window.resetsAt,true)}`:''}>{window?.resetsAt&&<><Icon name="refresh" size={11}/>{relative(window.resetsAt)}</>}</small><div className="bar"><div className={r!=null&&r<20?'low':''} style={{width:`${r??0}%`}}/><i style={{left:`${reserve}%`}}/></div></div>;}

// The dashed part is an estimate: the recent pace, until the limit or the reset.
function History({a,now,x,ticks,at,events,busy}:any){
  const quota=a.session||a.weekly,points:[number,number][]=(a.history||[]).filter((h:Row)=>h.used!=null).map((h:Row)=>[Date.parse(h.at),100-h.used] as [number,number]).filter((p:[number,number])=>p[0]>now-PAST&&p[0]<now);
  if(quota)points.push([now,remaining(quota)!]);
  const y=(left:number)=>100-left,parts=points.reduce((all:[number,number][][],p,i)=>{i&&p[0]-points[i-1][0]<HOUR/2?all.at(-1)!.push(p):all.push([p]);return all;},[]);
  const path=(part:[number,number][])=>part.map(([t,left],i)=>`${i?'L':'M'}${(x(t)*10).toFixed(1)} ${y(left).toFixed(1)}`).join('');
  const ahead=project(points,now,Date.parse(a.session?.resetsAt),busy,a.policy.sessionReserve);
  const seen=at!==null&&at<=now?points.reduce((best:any,p)=>Math.abs(p[0]-at)<Math.abs((best?.[0]??-Infinity)-at)?p:best,null):null,shown=seen&&Math.abs(seen[0]-at)<HOUR/3?seen:null;
  return <div className="board-chart" {...events} role="img" aria-label={`5-hour quota left over the last 24 hours, now ${pct(remaining(quota))}`}>
    <svg viewBox="0 0 1000 100" preserveAspectRatio="none">{ticks.map((t:number)=><line key={t} className="tick" x1={x(t)*10} x2={x(t)*10} y1={-20} y2={120}/>)}
      {parts.filter(p=>p.length>1).map((p,i)=><g key={i}><path className="area" d={`${path(p)}L${(x(p.at(-1)![0])*10).toFixed(1)} 100L${(x(p[0][0])*10).toFixed(1)} 100Z`}/><path className="line" d={path(p)}/></g>)}
      {ahead.length>1&&<path className="line ahead" d={path(ahead)}/>}
      <line className="now" x1={x(now)*10} x2={x(now)*10} y1={-20} y2={120}/>{at!==null&&<line className="cursor" x1={x(at)*10} x2={x(at)*10} y1={-20} y2={120}/>}</svg>
    {shown&&<b style={{left:`${Math.min(94,x(at))}%`,top:`${Math.min(70,y(shown[1]))}%`}}>{Math.round(shown[1])}%</b>}
  </div>;
}
