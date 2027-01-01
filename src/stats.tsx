import {useEffect,useState} from 'react';
import {accountLabel} from './accounts.mjs';
import {Empty,Row} from './ui';
import {byConversation,duration,firstHour,periodLabel,periods,points,scale,total,usageOf,views} from './usage.mjs';

// What a goal or a conversation really cost: work without the holds, quota by account.
export function UsageFigures({state,threads}:any){
  const u:any=usageOf(state.usage,threads);if(!u)return null;
  const accounts=state.accounts.filter((a:Row)=>u.accounts[a.id]>0),figure=(label:string,value:string)=><div key={label}><dt>{label}</dt><dd>{value}</dd></div>;
  return <dl className="figures">{figure('Worked',duration(u.worked))}{u.held>=60000&&figure('On hold',duration(u.held))}{figure('Weekly quota',points(u.weekly))}{accounts.length>1&&accounts.map((a:Row)=>figure(accountLabel(a,state.accounts),points(u.accounts[a.id])))}</dl>;
}

export function Statistics({state,api}:any){
  const[view,setView]=useState('days'),[data,setData]=useState<Row|null>(null),[hidden,setHidden]=useState<string[]>([]),[error,setError]=useState('');
  const now=Date.parse(state.now);
  useEffect(()=>{let alive=true;const load=()=>api(`/usage?from=${firstHour(view,Date.now())}`).then((d:Row)=>{if(alive){setData({...d,view});setError('');}},(e:any)=>alive&&setError(e.message));load();const id=setInterval(load,60000);return()=>{alive=false;clearInterval(id);};},[view]);
  const known=state.accounts.map((a:Row,i:number)=>({id:a.id,name:accountLabel(a,state.accounts),color:`var(--series-${i%8+1})`}));
  const rows:Row[]=data?.view===view?data!.rows:[],list:any[]=periods(view,rows,now),shown=new Set(list.flatMap(p=>p.rows));
  const used=[...known,...[...new Set(rows.map(r=>r.account))].filter(id=>!known.some((a:Row)=>a.id===id)).map(id=>({id,name:id?'Removed account':'Unknown account',color:'var(--muted)'}))].filter((a:Row)=>rows.some(r=>shown.has(r)&&r.account===a.id&&r.weekly>0));
  const visible=used.filter((a:Row)=>!hidden.includes(a.id)),keep=(rs:Row[])=>rs.filter(r=>!hidden.includes(r.account));
  const bars=list.map(p=>({...p,rows:keep(p.rows)})),conversations:any[]=byConversation(bars.flatMap(p=>p.rows),data?.titles);
  return <section className="panel stats-panel">
    <div className="stats-bar"><div className="segmented">{Object.entries(views).map(([id,v]:any)=><button key={id} aria-pressed={view===id} onClick={()=>setView(id)}>{v.label}</button>)}</div>
      <div className="stats-legend">{used.map((a:Row)=><button key={a.id} aria-pressed={!hidden.includes(a.id)} onClick={()=>setHidden(h=>h.includes(a.id)?h.filter(x=>x!==a.id):[...h,a.id])}><i style={{background:a.color}}/>{a.name}</button>)}</div></div>
    {error?<p className="muted">{error}</p>:!data||data.view!==view?<div className="usage-chart"/>:!used.length?<Empty title="No quota used yet" icon="chart"/>:<>
      <Chart {...{view,bars,accounts:visible,titles:data.titles}}/>
      <div className="table-scroll"><table className="stats-table"><thead><tr><th>Conversation</th><th>Worked</th><th>On hold</th>{visible.length>1&&visible.map((a:Row)=><th key={a.id}>{a.name}</th>)}<th>Weekly quota</th><th>Per hour</th></tr></thead>
        <tbody>{conversations.map(c=><Line key={c.id} {...{c,state,accounts:visible}}/>)}</tbody>
        {conversations.length>1&&<tfoot><Line c={{title:'Total',...total(bars.flatMap(p=>p.rows))}} {...{state,accounts:visible}}/></tfoot>}</table></div></>}
  </section>;
}

function Line({c,state,accounts}:any){
  const thread=c.id&&state.t3Threads.find((t:Row)=>t.id===c.id),time=(ms:number)=>ms>=30000?duration(ms):'–';
  return <tr><th scope="row">{thread?<a href={`${state.connection.origin}/${encodeURIComponent(thread.projectId||'quota-burn')}/${encodeURIComponent(thread.id)}`} target="_blank" rel="noreferrer">{thread.title}</a>:c.title}</th><td>{time(c.worked)}</td><td>{time(c.held)}</td>
    {accounts.length>1&&accounts.map((a:Row)=><td key={a.id}>{c.accounts[a.id]?points(c.accounts[a.id]):'–'}</td>)}<td><b>{points(c.weekly)}</b></td><td>{c.id&&c.worked>=600000?points(c.weekly/(c.worked/3600000)):'–'}</td></tr>;
}

function Chart({view,bars,accounts,titles}:any){
  const[at,setAt]=useState<number|null>(null),totals=bars.map((p:Row)=>total(p.rows)),ticks=scale(Math.max(...totals.map((t:any)=>t.weekly))),top=ticks.at(-1)!,every=Math.ceil(bars.length/(view==='hours'?8:14));
  const open=at!==null&&bars[at]?at:null;
  return <div className={`usage-chart ${view}`} onPointerLeave={()=>setAt(null)}>
    <span className="usage-unit">Weekly quota used</span>
    <div className="usage-grid">{ticks.map(t=><div key={t} style={{bottom:`${t/top*100}%`}}><span>{t}%</span></div>)}</div>
    <div className="usage-bars">{bars.map((p:Row,i:number)=><div key={p.key} className={open===i?'open':''} tabIndex={0} role="img" aria-label={`${periodLabel(view,p.key,true)}: ${points(totals[i].weekly)}`} onPointerEnter={()=>setAt(i)} onPointerDown={()=>setAt(i)} onFocus={()=>setAt(i)} onBlur={()=>setAt(null)}>
      <div className="usage-stack">{accounts.filter((a:Row)=>totals[i].accounts[a.id]>0).map((a:Row)=><i key={a.id} style={{height:`${totals[i].accounts[a.id]/top*100}%`,background:a.color}}/>).reverse()}</div>
      <time>{(bars.length-1-i)%every===0?periodLabel(view,p.key):''}</time></div>)}</div>
    {open!==null&&<Detail {...{view,period:bars[open],sums:totals[open],accounts,titles}} style={open<bars.length/2?{left:`calc(${(open+1)/bars.length} * (100% - 44px) + 52px)`}:{right:`calc(${1-open/bars.length} * (100% - 44px) + 8px)`}}/>}
  </div>;
}

function Detail({view,period,sums,accounts,titles,style}:any){
  const list:any[]=byConversation(period.rows,titles),count=list.filter(c=>c.id).length,own=accounts.filter((a:Row)=>sums.accounts[a.id]>0);
  return <div className="usage-detail" style={style}>
    <div className="line-between"><span>{periodLabel(view,period.key,true)}</span><b>{points(sums.weekly)}</b></div>
    {count>0&&<p>{count} conversation{count>1?'s':''} · {duration(sums.worked)}</p>}
    {own.length>1&&<ul>{own.map((a:Row)=><li key={a.id}><i style={{background:a.color}}/><span>{a.name}</span><b>{points(sums.accounts[a.id])}</b></li>)}</ul>}
    {count>0&&<ul>{list.slice(0,7).map(c=><li key={c.id}><span>{c.title}</span><b>{points(c.weekly)}</b></li>)}{list.length>7&&<li><span>+{list.length-7}</span></li>}</ul>}
  </div>;
}
