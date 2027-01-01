import React from 'react';
import {conversations,profileAccounts} from './accounts.mjs';
import {Badge,Button,pct,QuotaBar,relative,Row} from './ui';

// The accounts behind a shared profile: the one in use, and a switch to another one.
function SharedAccounts({state,profile,busy,send}:any){
  const {stay,next}=state.profiles?.[profile.key]||{},put=(body:Row,message:string)=>send(`/profiles/${encodeURIComponent(profile.key)}`,body,message,'PUT');
  return <><ul className="account-lines">{profileAccounts(state,profile.ids).map((a:any)=><li key={a.account.id}><div><b>{a.name}</b><span>{a.session!=null&&<>5-hour {pct(a.session)} · </>}weekly {pct(a.weekly)}</span></div>
      {a.inUse?<Badge tone="green">In use</Badge>:next===a.account.id?<Button disabled={busy} onClick={()=>put({use:null},'Switch cancelled.')}>Cancel switch</Button>
        :<Button disabled={busy||a.spent} title={a.spent?'At its limit':''} onClick={()=>put({use:a.account.id},`Switching to ${a.name}.`)}>Switch</Button>}</li>)}</ul>
    <label className="setting-row"><span>At the limit</span><select value={stay===false?'first':'stay'} disabled={busy} onChange={e=>put({stay:e.target.value==='stay'},'Saved.')}><option value="stay">2 windows per account</option><option value="first">First account available</option></select></label></>;
}

// Quotas and running conversations of one account or shared profile.
export function ConversationCard({state,profile,managed,busy,command}:any){
  const account=state.accounts.find((a:Row)=>a.id===profile.key),driver=(account||profile.instance)?.driver,policy=account?.policy;
  const{running,held}=conversations(state,profile,managed);
  const send=(path:string,body:Row,message:string,method='POST')=>command(path,method,body,message).catch(()=>{});
  const hold=(id:string,action:string,message:string,body:Row={})=>send(`/holds/${encodeURIComponent(id)}/${action}`,body,message);
  const title=(c:Row)=><a href={`${state.connection.origin}/${encodeURIComponent(c.projectId||'quota-burn')}/${encodeURIComponent(c.threadId)}`} target="_blank" rel="noreferrer" title="View in T3">{c.title}</a>;
  const problem=account&&(account.authStatus!=='authenticated'?'Sign-in required':account.unavailable?'Quotas unavailable':null);
  return <article className="panel conversation-card">
    <div className="line-between"><div className="account-title"><div className="account-logo">{driver==='claudeAgent'?'A':driver==='antigravity'?'G':'C'}</div><h3>{profile.label}</h3></div>{problem&&<Badge tone="amber">{problem}</Badge>}</div>
    {account?<>{(account.session||!account.weekly)&&<QuotaBar label="5-hour" window={account.session} reserve={policy.sessionReserve}/>}<QuotaBar label="Weekly" window={account.weekly} reserve={policy.weeklyReserve}/>
      <label className="setting-row"><span>Pause at the limit</span><input type="checkbox" checked={!!policy.holdConversations} disabled={busy} onChange={e=>send(`/accounts/${account.id}/policy`,{holdConversations:e.target.checked},'Saved.','PUT')}/></label></>
      :<SharedAccounts {...{state,profile,busy,send}}/>}
    {running.length>0&&<><h4>Running</h4><ul>{running.map((c:Row)=><li key={c.threadId}><div>{title(c)}{c.pausing&&<small>{state.hooks?.[driver]?'Pausing…':'Pausing… No answer from the agent yet.'}</small>}</div>{!c.managed&&(c.pausing?<Button disabled={busy} onClick={()=>hold(c.threadId,'release','Pause cancelled.')}>Cancel</Button>:<Button icon="pause" disabled={busy} onClick={()=>hold(c.threadId,'pause','Pause requested.')}>Pause</Button>)}</li>)}</ul></>}
    {held.length>0&&<><h4>Paused</h4><ul>{held.map((h:Row)=><li key={h.threadId}><div>{title(h)}<small>{h.reason}{h.until&&!h.pause?` Resumes in ${relative(h.until)}.`:''}</small></div>{!h.managed&&<span className="hold-actions">{h.pause!=='manual'&&<label><input type="checkbox" checked={!h.pause} disabled={busy} onChange={e=>hold(h.threadId,'auto-resume','Saved.',{enabled:e.target.checked})}/>Auto-resume</label>}<Button kind="primary" icon="play" disabled={busy} onClick={()=>hold(h.threadId,'release','Conversation resumed.')}>Resume</Button></span>}</li>)}</ul></>}
  </article>;
}
