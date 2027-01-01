import React from 'react';
import {accountLabel,conversations,limitsText,profileAccounts} from './accounts.mjs';
import {Badge,Button,Icon,pct,QuotaBar,relative,Row} from './ui';

// What one T3 profile can use, and which account a shared profile is on.
export function AccountLines({state,ids,running=true}:any){
  return <ul className="account-lines">{profileAccounts(state,ids).map((a:any)=><li key={a.account.id}><div><b>{a.name}</b><span>{a.session!=null&&<>5-hour {pct(a.session)} · </>}weekly {pct(a.weekly)} left{a.account.session?.resetsAt?` · resets in ${relative(a.account.session.resetsAt)}`:''}</span></div>{a.inUse&&running&&<Badge tone="green">In use</Badge>}</li>)}</ul>;
}

function SharedProfile({state,profile,busy,send,onLimits}:any){
  const accounts=profileAccounts(state,profile.ids),stay=state.profiles?.[profile.key]?.stay!==false;
  const choose=(value:boolean)=>send(`/profiles/${encodeURIComponent(profile.key)}`,{stay:value},'Account change updated.','PUT');
  return <><AccountLines state={state} ids={profile.ids}/>
    <ul className="rule-list">{accounts.map((a:any)=><li key={a.account.id}><span>{a.name} is left at {limitsText(a.account.policy)}.</span><button type="button" className="text-button" onClick={()=>onLimits(a.account)}>Change</button></li>)}</ul>
    <fieldset className="choice"><legend>When every account is at its limit</legend>
      <label><input type="radio" name={`stay-${profile.key}`} checked={stay} disabled={busy} onChange={()=>choose(true)}/><span><b>Wait for the account in use</b><small>Two 5-hour windows in a row on each account, so half as many changes. Used when its reset is at most an hour after the first one.</small></span></label>
      <label><input type="radio" name={`stay-${profile.key}`} checked={!stay} disabled={busy} onChange={()=>choose(false)}/><span><b>Use the first account available</b><small>Never waits longer, but changes account more often. After each change, Codex reads the whole conversation again.</small></span></label></fieldset></>;
}

// Quotas and running conversations of one account or shared profile.
export function ConversationCard({state,profile,managed,busy,command,onLimits}:any){
  const account=state.accounts.find((a:Row)=>a.id===profile.key),driver=(account||profile.instance)?.driver;
  const{running,held}=conversations(state,profile,managed),policy=account?.policy,on=!!policy?.holdConversations,waiting=held.some((h:Row)=>!h.pause||h.pause==='keep'&&h.until);
  const shared=account?.instances.find((i:Row)=>i.shared);
  const send=(path:string,body:Row,message:string,method='POST')=>command(path,method,body,message).catch(()=>{});
  const hold=(id:string,action:string,message:string,body:Row={})=>send(`/holds/${encodeURIComponent(id)}/${action}`,body,message);
  const title=(c:Row)=><a href={`${state.connection.origin}/${encodeURIComponent(c.projectId||'quota-burn')}/${encodeURIComponent(c.threadId)}`} target="_blank" rel="noreferrer" title="View in T3">{c.title}</a>;
  const problem=account&&(account.authStatus!=='authenticated'?'Sign-in required':account.unavailable?'Quotas unavailable':null);
  return <article className="panel conversation-card">
    <div className="line-between"><div className="account-title"><div className="account-logo">{driver==='claudeAgent'?'A':driver==='antigravity'?'G':'C'}</div><div><h3>{account?.name||profile.label}</h3>{!account?<span>Changes account by itself</span>:profile.label!==account.name&&<span>{profile.label}</span>}</div></div>{account?<Badge tone={problem||on&&waiting?'amber':on?'green':'neutral'}>{problem||(!on?'No automatic pause':waiting?'Waiting for quota':'Monitoring')}</Badge>:<Badge tone={held.some((h:Row)=>h.until)?'amber':'green'}>{held.some((h:Row)=>h.until)?'Waiting for quota':'Always on'}</Badge>}</div>
    {account?<>{(account.session||!account.weekly)&&<QuotaBar label="5-hour quota" window={account.session} reserve={policy.sessionReserve}/>}<QuotaBar label="Weekly quota" window={account.weekly} reserve={policy.weeklyReserve}/>
      <div className="monitor-row"><span><strong>{on?'Pauses at the limit':'Does not pause at the limit'}</strong><small>{on?`At ${limitsText(policy)}, then continues after the reset.`:'The provider stops the conversations itself. You can still pause one.'}{shared?` Not for ${shared.name}, which changes account.`:''} <button type="button" className="text-button" onClick={()=>onLimits(account)}>Limits</button></small></span><Button kind={on?'':'primary'} icon={on?'stop':'play'} disabled={busy} title={on?'Also resumes the conversations held at a limit':''} onClick={()=>send(`/accounts/${account.id}/policy`,{holdConversations:!on},on?'Automatic pauses stopped.':'Automatic pauses started.','PUT')}>{on?'Stop':'Start'}</Button></div></>
      :<SharedProfile {...{state,profile,busy,send,onLimits}}/>}
    <h4>Running ({running.length})</h4><ul>{running.map((c:Row)=><li key={c.threadId}><div>{title(c)}<small>{c.goal?'Goal · ':''}{c.pausing?`Pausing at the next ${driver==='codex'?'step':'tool'}…`:'Running'}</small></div>{!c.managed&&(c.pausing?<Button disabled={busy} onClick={()=>hold(c.threadId,'release','Pause cancelled.')}>Cancel</Button>:<Button icon="pause" disabled={busy} onClick={()=>hold(c.threadId,'pause','Pause requested.')}>Pause</Button>)}</li>)}{!running.length&&<li className="muted">No running conversations</li>}</ul>
    {running.some((c:Row)=>c.pausing)&&!state.hooks?.[driver]&&<div className="soft-note"><Icon name="bolt" size={15}/><span>No agent has contacted Quotaburn since it started. Check that its hooks are installed.</span></div>}
    {held.length>0&&<><h4>Paused ({held.length})</h4><ul>{held.map((h:Row)=><li key={h.threadId}><div>{title(h)}<small>{h.goal?'Goal · ':''}{h.reason}{h.until&&!h.pause?` Resumes in ${relative(h.until)}.`:h.pause==='keep'&&h.until?' Automatic resume is off.':''}</small></div>{!h.managed&&<span className="hold-actions">{h.pause!=='manual'&&<Button disabled={busy} onClick={()=>hold(h.threadId,'auto-resume',h.pause?'Automatic resume enabled.':'Automatic resume disabled.',{enabled:!!h.pause})}>{h.pause?'Enable auto-resume':'Disable auto-resume'}</Button>}<Button kind="primary" icon="play" disabled={busy} onClick={()=>hold(h.threadId,'release','Conversation resumed.')}>Resume</Button></span>}</li>)}</ul></>}
  </article>;
}
