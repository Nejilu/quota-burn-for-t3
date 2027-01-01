// Agent hooks ask this gate before their next step. A held step keeps the T3
// turn open and resumes in place, without Stop or a follow-up message.
import { driverOf,readingMaxAge,sessionSpent,unstarted } from './providers.mjs';
import { activeStatuses,isBusy } from './planner.mjs';
import { earliest,sessionRoom,sharedAccounts,staysOn,SWITCH_ROOM } from './shared.mjs';
import { goalThreads } from './goals.mjs';

const drivers={codex:'codex',claude:'claudeAgent',antigravity:'antigravity'};
const identifier=/^[\w.:-]{1,200}$/;
// A hook asks again every few seconds. Silence means its process ended.
export const WAITER_TTL_MS=20000;
const LOOKUP_MS=5000;
const FRESH_MS=300000;
// Without a new reading, release a conversation this long after its known reset.
const UNREAD_MS=600000;
// The quota Codex reports with a request does not include that request. Close to a
// limit, read the quota again before the next one. Points above the limit:
const CLOSE_POINTS={session:8,weekly:1};
// One answer waits this long for the reading, and a hook at most CHECK_MS in all.
const ANSWER_MS=2000,CHECK_MS=10000;
// Requests in the average cost, and the fewest that give one.
const PACE_REQUESTS=8,PACE_MIN=2,SAME_RESET_MS=120000;
// Wait before trying an account again after a failed change.
const FAILED_MS=300000;

export const nativeSessions=thread=>[...new Set((thread?.providerThreads||[]).map(t=>t.nativeThreadRef?.nativeId).filter(Boolean))];

const sameReset=(a,b)=>Math.abs(Date.parse(a.resetsAt)-Date.parse(b.resetsAt))<=SAME_RESET_MS;
const recent=(account,now)=>!!account&&!account.unavailable&&now-Date.parse(account.checkedAt)<=readingMaxAge(account,FRESH_MS);
// Limits for conversations the user started. Unlike managed work, an unknown
// quota never blocks them; it only keeps an existing hold in place.
export function conversationLimit(account,policy,now=Date.now(),held=null){
  if(!recent(account,now))return held?.until&&now-Date.parse(held.until)<UNREAD_MS?held:null;
  const hits=[];
  for(const [window,keep,kind] of [[account.session,policy.sessionReserve,'session'],[account.weekly,policy.weeklyReserve,'weekly']]){
    if(!window||unstarted(window)||!Number.isFinite(window.usedPercent)||!(kind==='session'?sessionSpent(window,keep):100-window.usedPercent<=keep))continue;
    const reset=Date.parse(window.resetsAt);
    // The window ended after this reading. Wait for the next one if already held.
    if(Number.isFinite(reset)&&reset<=now){if(held&&now-reset<UNREAD_MS)hits.push(held);continue;}
    hits.push({kind,reason:kind==='session'?'Session limit reached.':'Weekly limit reached.',until:Number.isFinite(reset)?new Date(reset).toISOString():null});
  }
  return hits.sort((a,b)=>Date.parse(b.until||0)-Date.parse(a.until||0))[0]||null;
}

// Codex reports the quota after each request. The relay passes it on, with its account.
function reading(limits,now){
  const at=Date.parse(limits?.checkedAt),windows={};if(!Number.isFinite(at)||at>now+5000)return null;
  for(const w of [limits.primary,limits.secondary]){
    if(!w||!Number.isFinite(w.usedPercent)||w.usedPercent<0||w.usedPercent>100||!Number.isFinite(w.resetsAt)||!(w.windowDurationMins>0))continue;
    windows[w.windowDurationMins>1440?'weekly':'session']={usedPercent:w.usedPercent,resetsAt:new Date(w.resetsAt*1000).toISOString()};
  }
  return windows.session||windows.weekly?{at,...windows}:null;
}

export const closeToLimit=(account,policy)=>[['session',policy.sessionReserve],['weekly',policy.weeklyReserve]].some(([kind,keep])=>100-account[kind]?.usedPercent-keep<=CLOSE_POINTS[kind]);

// The limit behind a hold. A pause chosen by the user is not one.
const heldLimit=(waiter,account)=>waiter?.accountId!==account.id?null:waiter.pause?waiter.limit:waiter;

export class Gate {
  constructor(engine){this.engine=engine;this.answered={};this.waiters=new Map();this.seen=new Map();this.sessions=new Map();this.missed=new Map();this.skipped=new Map();this.refused=new Map();this.readings=new Map();this.checks=new Map();this.rereads=new Map();this.order=0;this.paces=new Map(engine.store.list('paces').map(p=>[p.id,p]));}
  // The account with its most recent quota, from T3 or from Codex itself.
  latest(account){
    const r=account.instances?.filter(i=>!i.shared).map(i=>this.readings.get(i.id)).find(Boolean);
    if(!r||account.unavailable||r.at<=Date.parse(account.checkedAt))return this.withPace(account);
    const merge=kind=>account[kind]&&r[kind]?{...account[kind],...r[kind]}:account[kind];
    return this.withPace({...account,session:merge('session'),weekly:merge('weekly'),checkedAt:new Date(r.at).toISOString()});
  }
  // The average cost of a request in this session, once measured close to the limit.
  withPace(account){
    const pace=this.paces.get(account.id),steps=pace?pace.used.length-1:0;
    if(steps<PACE_MIN||!account.session||!sameReset(pace,account.session))return account;
    return {...account,session:{...account.session,perRequest:(pace.used.at(-1)-pace.used[0])/steps}};
  }
  // One more request ended, and this is the new reading.
  measure(account){
    const {usedPercent:used,resetsAt}=account?.session||{};if(!Number.isFinite(used)||!resetsAt)return;
    const old=this.paces.get(account.id),follows=old&&sameReset(old,account.session)&&used>=old.used.at(-1);
    const pace={id:account.id,resetsAt,used:[...(follows?old.used:[]),used].slice(-PACE_REQUESTS-1)};
    this.paces.set(account.id,pace);this.engine.store.put('paces',pace);
  }
  // True once the quota was read after this hook started, or when no reading came in time.
  async reread(account,order,wait){
    const end=Date.now()+wait;
    for(;;){
      let read=this.rereads.get(account.id);
      if(!read||read.done&&read.order<=order){
        read={order:++this.order,done:false};this.rereads.set(account.id,read);
        const ids=account.instances.filter(i=>!i.shared).map(i=>i.id),current=read;
        read.promise=(async()=>this.engine.t3.reread(ids))().catch(()=>{current.failed=true;}).finally(()=>{current.done=true;});
      }
      if(read.done&&read.order>order)return read.failed?null:true;
      const left=end-Date.now();if(left<=0)return false;
      let timer;await Promise.race([read.promise,new Promise(r=>{timer=setTimeout(r,left);})]);clearTimeout(timer);
    }
  }
  // The account a shared profile runs on. It stays the same between two turns.
  used(source){
    const store=this.engine.store;
    for(const id of new Set(this.engine.accounts().flatMap(a=>a.instances).filter(i=>i.shared?.includes(source)).map(i=>i.id)))
      if(store.get('using',id)?.source!==source)store.put('using',{id,source,since:new Date().toISOString()});
  }
  // Why the user cannot move a shared profile to this account now.
  unusable({source,account},now=Date.now()){
    const policy=this.engine.policy(account.id);
    return account.authStatus!=='authenticated'?'Sign in to this account in T3 first.':policy.paused?'This account is paused.':this.failed(source,now)?'Could not change account. Try again in a few minutes.'
      :!recent(account,now)?'The quota of this account is unknown.':conversationLimit(account,policy,now)?.reason||null;
  }
  // The account the user chose for a shared profile. Each running conversation goes
  // there once; the limits then decide again.
  wish(instanceId,threadId,source){
    const {store,t3}=this.engine,{use,moved=[],...profile}=store.get('profiles',instanceId)||{};
    if(!use||source!==use)return use&&!moved.includes(threadId)?use:null;
    const done=[...new Set([...moved,threadId])],left=(t3.shell?.threads||[]).some(t=>isBusy(t)&&t.modelSelection?.instanceId===instanceId&&!done.includes(t.id));
    if(!left)store.put('profiles',profile);else if(done.length>moved.length)store.put('profiles',{...profile,use,moved:done});
    return null;
  }
  dropWish(instanceId,source){
    const {use,moved,...profile}=this.engine.store.get('profiles',instanceId)||{};if(use!==source)return;
    // A failed change is already in the log.
    this.engine.store.put('profiles',profile);if(!this.failed(source))this.engine.store.log('account',`${this.name(source)} is no longer available: account not changed.`,{},'error');
  }
  failed(source,now=Date.now()){return (this.refused.get(source)||0)>now;}
  live(now=Date.now()){for(const [id,w] of this.waiters)if(now-w.lastSeen>WAITER_TTL_MS)this.waiters.delete(id);return [...this.waiters.values()];}
  holding(runId){return this.live().some(w=>w.runId===runId);}
  lastSeen(runId){return this.seen.get(runId)||0;}
  // One row per conversation: parallel tool calls wait together.
  list(){const rows=new Map();for(const w of this.live()){const old=rows.get(w.threadId);if(!old||w.since<old.since)rows.set(w.threadId,w);}
    return [...rows.values()].map(({threadId,title,projectId,accountId,instanceId,runId,pause,reason,until,since})=>({threadId,title,projectId,accountId,instanceId,managed:!!runId,pause:pause||null,reason,until,since:new Date(since).toISOString()}));}
  release(threadId){
    const held=this.live().filter(w=>w.threadId===threadId),pause=this.engine.store.get('pauses',threadId);
    if(!held.length&&!pause)throw new Error('This conversation is no longer on hold.');
    if(held.some(w=>w.runId))throw new Error('Pause or resume the goal instead.');
    if(pause)this.engine.store.remove('pauses',threadId);
    // Also ignore the limit in progress, until its reset.
    const limits=held.map(w=>Date.parse(w.until)).filter(Number.isFinite);
    if(held.length&&(!pause||limits.length))this.skipped.set(threadId,Math.max(...limits,Date.now()+60000));
    for(const [id,w] of this.waiters)if(w.threadId===threadId)this.waiters.delete(id);
    this.engine.store.log('hold',`${held.length?'Released':'Pause cancelled'}: ${held[0]?.title||pause.title}`,{threadId});
  }
  // The user's own pause, whatever the quota. The turn waits at its next step.
  pause(threadId){
    const {t3,store}=this.engine,thread=t3.shell?.threads?.find(t=>t.id===threadId),instanceId=thread?.modelSelection?.instanceId;
    if(!isBusy(thread))throw new Error('This conversation is not running.');
    if(this.engine.runs().some(r=>r.threadId===threadId&&activeStatuses.includes(r.status)))throw new Error('Pause or resume the goal instead.');
    if(t3.compatibility?.protocol!==2||!this.engine.accounts().some(a=>a.instances.some(i=>i.id===instanceId)))throw new Error('This conversation cannot be paused.');
    store.put('pauses',{id:threadId,kind:'manual',instanceId,title:thread.title||'Conversation',since:new Date().toISOString()});
    this.skipped.delete(threadId);this.missed.clear();
    store.log('hold',`Pause requested: ${thread.title||'Conversation'}`,{threadId});
  }
  // Without automatic resume, a conversation held at a limit also waits after the reset.
  autoResume(threadId,enabled){
    const {store}=this.engine,held=this.live().find(w=>w.threadId===threadId),pause=store.get('pauses',threadId);
    if(!held)throw new Error('This conversation is no longer on hold.');
    if(held.runId)throw new Error('Pause or resume the goal instead.');
    if(pause?.kind==='manual')throw new Error('This conversation was paused manually. Resume it instead.');
    if(enabled)store.remove('pauses',threadId);
    else store.put('pauses',{id:threadId,kind:'keep',instanceId:held.instanceId,title:held.title,since:new Date().toISOString()});
    store.log('hold',`Automatic resume ${enabled?'on':'off'}: ${held.title}`,{threadId});
  }
  // A pause belongs to one turn. Forget it once T3 reports that the turn ended.
  prune(){
    for(const p of this.engine.store.list('pauses')){
      if(isBusy(this.engine.t3.shell?.threads?.find(t=>t.id===p.id))||this.live().some(w=>w.threadId===p.id))continue;
      this.engine.store.remove('pauses',p.id);
      this.engine.store.log('hold',`Turn ended, pause removed: ${p.title}`,{threadId:p.id});
    }
  }
  paused(thread,limit){
    const pause=this.engine.store.get('pauses',thread.threadId);if(!pause)return null;
    const reason=pause.kind==='manual'?'Paused manually.':limit?.reason||'Automatic resume is off.';
    return {...thread,pause:pause.kind,limit:limit||null,reason,until:limit?.until||null};
  }

  async decide({provider,session,root,id,account,failed,limits}={}){
    const driver=drivers[provider],ids=[session,root].filter(v=>typeof v==='string'&&identifier.test(v)),now=Date.now();
    if(!driver||!ids.length||typeof id!=='string'||!identifier.test(id))return {hold:false};
    this.answered[driver]=new Date(now).toISOString();
    const previous=this.waiters.get(id)||null;
    // Set when the conversation runs behind the relay: the account in use.
    const source=driver==='codex'&&typeof account==='string'&&identifier.test(account)?account:null;
    if(source){const r=limits?.account===source?reading(limits,now):null;if(r)this.readings.set(source,r);this.used(source);}
    if(source&&typeof failed==='string'&&identifier.test(failed)&&failed!==source){
      if(!this.failed(failed,now))this.engine.store.log('account',`Could not change to account: ${this.name(failed)}`,{},'error');
      this.refused.set(failed,now+FAILED_MS);
    }
    const find=async checked=>{
      const target=await this.managed(driver,ids,now,source,checked);
      return target!==undefined?target:source?this.shared(ids,source,previous,now,checked):this.conversation(driver,ids,previous,now,checked);
    };
    let target=await find(false);
    if(target?.check){
      const asked=this.checks.get(id)||{at:now,order:this.order};this.checks.set(id,asked);
      const read=await this.reread(target.check,asked.order,ANSWER_MS);
      if(read===false&&Date.now()-asked.at<CHECK_MS)return {hold:true,until:null,checking:true};
      this.checks.delete(id);
      if(this.checks.size>200)this.checks.clear();
      if(read)this.measure(this.engine.accounts().find(a=>a.id===target.check.id));
      target=await find(true);
    }
    if(source&&previous?.use===source&&!previous.runId)this.engine.store.log('account',`Account changed to ${this.name(source)}: ${previous.title}`,{threadId:previous.threadId});
    if(!target){this.waiters.delete(id);return {hold:false};}
    if(!previous&&!target.runId&&!target.use&&!this.live(now).some(w=>w.threadId===target.threadId))
      this.engine.store.log('hold',`On hold: ${target.title}`,{threadId:target.threadId});
    this.waiters.set(id,{...target,since:previous?.since||now,lastSeen:Date.now()});
    return {hold:true,until:target.until||null,...(target.use?{account:target.use}:{})};
  }
  // T3 often gives two accounts the same name: add the profile then.
  name(source){const accounts=this.engine.accounts(),a=accounts.find(a=>a.instances.some(i=>i.id===source));return !a?.name?source:accounts.some(o=>o!==a&&o.name===a.name)?`${a.name} · ${source}`:a.name;}

  // Undefined when Quotaburn did not start this conversation, null to continue.
  async managed(driver,ids,now,source,checked){
    const runs=this.engine.runs().filter(r=>r.wireProtocol===2&&activeStatuses.includes(r.status)&&r.driver===driver);
    for(const run of runs){
      let known=run.nativeSessions?.some(s=>ids.includes(s));
      if(!known&&this.lookup(run.id+ids[0],now)){
        const thread=await this.engine.t3.readThread(run.threadId).catch(()=>null);
        known=nativeSessions(thread).some(s=>ids.includes(s));
      }
      if(!known)continue;
      this.seen.set(run.id,Date.now());
      const latest=this.engine.store.get('runs',run.id)||run;
      // While T3 processes a Stop, do not let one more model step through.
      const hold=latest.status==='interrupting'?{reason:latest.stopReason,until:null}:latest.hold;
      const target={runId:run.id,threadId:run.threadId,instanceId:run.instanceId,title:run.projectName,projectId:null,accountId:latest.accountId};
      if(hold)return {...target,reason:hold.reason,until:hold.until||null};
      const wanted=source&&sharedAccounts(this.engine.accounts(),run.instanceId).find(m=>m.account.id===latest.accountId)?.source;
      if(wanted&&wanted!==source)return {...target,reason:'Changing account.',until:null,...(this.failed(wanted,now)?{}:{use:wanted})};
      // The scheduler acts on the new reading within seconds. Wait for it at the limit.
      const account=this.engine.accounts().find(a=>a.id===latest.accountId),policy=account&&this.engine.policy(account.id);
      if(driver!=='codex'||!account||!closeToLimit(account,policy))return null;
      if(!checked)return {check:account};
      const limit=conversationLimit(account,policy,Date.now());
      return limit&&{...target,reason:limit.reason,until:limit.until};
    }
    return undefined;
  }
  lookup(key,now){
    if(now-(this.missed.get(key)||0)<LOOKUP_MS)return false;
    if(this.missed.size>500)this.missed.clear();
    this.missed.set(key,now);return true;
  }

  async conversation(driver,ids,previous,now,checked){
    const engine=this.engine,goal=engine.activeGoal(),mine=a=>!!goal&&a.instances.some(i=>goal.instanceIds.includes(i.id));
    const limited=engine.accounts().filter(a=>driverOf(a)===driver).map(a=>{
      const policy=engine.policy(a.id);
      return (policy.holdConversations||mine(a))&&{account:a,limit:conversationLimit(a,policy,now,heldLimit(previous,a))};
    }).filter(x=>x?.limit);
    const close=checked||driver!=='codex'?[]:engine.accounts().filter(a=>driverOf(a)===driver&&recent(a,now)&&!limited.some(x=>x.account.id===a.id)&&(engine.policy(a.id).holdConversations||mine(a))&&closeToLimit(a,engine.policy(a.id)));
    const own=engine.accounts().filter(a=>driverOf(a)===driver).flatMap(a=>a.instances.map(i=>i.id));
    const pauses=engine.store.list('pauses').map(p=>p.instanceId).filter(id=>own.includes(id));
    if(!limited.length&&!pauses.length&&!close.length)return null;
    const thread=await this.thread(ids,[...[...limited.map(x=>x.account),...close].flatMap(a=>a.instances.map(i=>i.id)),...pauses],now);
    if(!thread)return null;
    // The active goal waits at the limits even where other conversations do not.
    const uses=a=>a.instances.some(i=>i.id===thread.instanceId),waits=a=>uses(a)&&(engine.policy(a.id).holdConversations||goalThreads(goal).includes(thread.threadId)),hit=limited.find(x=>waits(x.account));
    const target={...thread,accountId:hit?.account.id||engine.accounts().find(uses)?.id||null},paused=this.paused(target,hit?.limit);
    if(paused)return paused;
    if((this.skipped.get(thread.threadId)||0)>now)return null;
    const check=close.find(waits);
    return hit?{...target,reason:hit.limit.reason,until:hit.limit.until}:check?{check}:null;
  }
  // Several accounts share this profile. At the limit of the account in use, continue
  // on another one, or wait for the first reset when none has quota left.
  async shared(ids,source,previous,now,checked){
    const engine=this.engine,accounts=engine.accounts(),limit=a=>conversationLimit(a,engine.policy(a.id),now,heldLimit(previous,a));
    const current=accounts.find(a=>a.instances.some(i=>i.id===source)),reached=current&&limit(current);
    const close=!checked&&!!current&&!reached&&recent(current,now)&&closeToLimit(current,engine.policy(current.id));
    const profiles=current?.instances.filter(i=>i.shared).map(i=>i.id);
    if(!current||!reached&&!close&&!engine.store.list('pauses').length&&!profiles.some(id=>engine.profile(id).use))return null;
    const thread=await this.thread(ids,profiles,now);
    if(!thread)return null;
    const target={...thread,accountId:current.id},paused=this.paused(target,reached);
    if(paused)return paused;
    const wish=this.wish(thread.instanceId,thread.threadId,source);
    if(wish){
      const member=sharedAccounts(accounts,thread.instanceId).find(m=>m.source===wish);
      if(member&&!this.unusable(member,now))return {...target,reason:'Changing account.',until:null,use:wish};
      this.dropWish(thread.instanceId,wish);
    }
    if((this.skipped.get(thread.threadId)||0)>now)return null;
    if(!reached)return close?{check:current}:null;
    const others=sharedAccounts(accounts,thread.instanceId).filter(m=>m.account!==current&&m.account.authStatus==='authenticated'&&!this.failed(m.source,now))
      .map(m=>({...m,policy:engine.policy(m.account.id),limit:limit(m.account)})).filter(m=>!m.policy.paused&&recent(m.account,now));
    const next=others.filter(m=>!m.limit&&sessionRoom(m.account,m.policy.sessionReserve)>=SWITCH_ROOM).sort((a,b)=>sessionRoom(b.account,b.policy.sessionReserve)-sessionRoom(a.account,a.policy.sessionReserve))[0];
    const first=earliest(reached.until,...others.map(m=>m.limit?.until)),stay=reached.kind==='session'&&engine.profile(thread.instanceId).stay;
    // Two sessions in a row on each account, when that costs little time.
    if(next&&!(stay&&staysOn(reached.until,previous?.waiting,now)))return {...target,reason:'Changing account.',until:null,use:next.source};
    return {...target,waiting:true,reason:reached.reason,until:stay&&staysOn(reached.until,true,Date.parse(next?reached.until:first))?reached.until:first};
  }
  // Only conversations T3 is running qualify: other uses of the same CLI home,
  // such as scheduled quota pings and terminals, are never held.
  async thread(ids,instances,now){
    const t3=this.engine.t3,busy=()=>(t3.shell?.threads||[]).filter(t=>isBusy(t)&&instances.includes(t.modelSelection?.instanceId));
    const known=ids.map(id=>this.sessions.get(id)).find(Boolean);
    if(known){const t=busy().find(t=>t.id===known);if(t)return {threadId:t.id,title:t.title||'Conversation',projectId:t.projectId,instanceId:t.modelSelection.instanceId};}
    if(!this.lookup(ids[0],now))return null;
    await t3.readShell().catch(()=>null);
    if(this.sessions.size>500)this.sessions.clear();
    for(const t of busy()){
      const detail=await t3.readThread(t.id).catch(()=>null);
      for(const s of nativeSessions(detail))this.sessions.set(s,t.id);
      if(nativeSessions(detail).some(s=>ids.includes(s)))return {threadId:t.id,title:t.title||'Conversation',projectId:t.projectId,instanceId:t.modelSelection.instanceId};
    }
    return null;
  }
}
