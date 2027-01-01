// Real work and weekly quota of each conversation. T3 and the agents only show the time
// since a turn started, which keeps running while a hook holds the conversation.
import { activeStatuses,isBusy } from './planner.mjs';

const FLUSH_MS=30000;
// Longer without a check: the computer slept or Quotaburn was off. Nothing is known.
const GAP_MS=600000;
// A provider can report work a few minutes late, never much later.
const LATE_MS=1200000,SAME_RESET_MS=300000;
// Around a reset, Codex can report the previous week again for a few minutes.
const PREVIOUS_MS=1800000;
const KIND='meters',CLOCK='clock';
const hourOf=at=>new Date(at).toISOString().slice(0,13);

export function work(meter,thread,ms,now) {
  if(now-(meter.workedAt||0)>LATE_MS)meter.work={};
  meter.work[thread]=(meter.work[thread]||0)+ms;meter.workedAt=now;
}
// One more reading of a weekly quota: what was spent since the previous one, and by whom.
// Codex reports whole numbers, so a step pays for all the work since the last step.
// Several conversations share it by working time. Without any, it was spent elsewhere.
export function read(meter,used,resetsAt,now) {
  const reset=Date.parse(resetsAt)||0;let before=meter.used;
  if(before!==undefined&&reset<meter.reset-SAME_RESET_MS){
    meter.previousAt??=now;if(now-meter.previousAt<PREVIOUS_MS)return [];
    // It lasts: the provider really moved the date. Start again from this reading.
    before=undefined;
  }
  delete meter.previousAt;
  const moved=Math.abs(reset-(meter.reset||0))>SAME_RESET_MS,restarted=used<before-5||moved&&used<before;
  const spent=before===undefined?0:restarted?used:Math.max(0,used-before);
  // Providers sometimes correct a reading down by a point: do not count that point twice.
  meter.used=before===undefined||restarted?used:Math.max(before,used);meter.reset=reset;
  if(!spent)return [];
  const shares=now-(meter.workedAt||0)>LATE_MS?[]:Object.entries(meter.work),total=shares.reduce((sum,[,ms])=>sum+ms,0);
  meter.work={};
  return total?shares.map(([thread,ms])=>[thread,spent*ms/total]):[['',spent]];
}

export class Usage {
  constructor(engine){this.engine=engine;this.meters=new Map();this.times=new Map();this.clock=null;this.flushedAt=0;}
  meter(account){
    if(!this.meters.has(account))this.meters.set(account,{work:{},...this.engine.store.get(KIND,account),id:account});
    return this.meters.get(account);
  }
  // The first start also counts the quota spent before, as far as the readings go. No
  // conversation is known for it.
  start(now) {
    if(this.clock)return;
    const {store}=this.engine;this.clock=store.get(KIND,CLOCK);if(this.clock){this.resumed=this.clock.held;return;}
    store.transaction(()=>{
      for(const {id} of this.engine.accounts()){
        const meter=this.meter(id),hours=new Map();
        for(const s of store.samples(id))for(const [,weekly] of read(meter,s.weekly,s.epoch,Date.parse(s.at)))hours.set(hourOf(s.at),(hours.get(hourOf(s.at))||0)+weekly);
        for(const [hour,weekly] of hours)store.addUsage({thread:'',account:id,hour,weekly});
        store.put(KIND,meter);
      }
      this.clock=store.put(KIND,{id:CLOCK,at:now,startedAt:now});
    });
  }
  // After each refresh of an account.
  measure(account,now=Date.now()) {
    this.start(now);
    if(account.unavailable||!Number.isFinite(account.weekly?.usedPercent))return;
    const {store}=this.engine,meter=this.meter(account.id),shares=read(meter,account.weekly.usedPercent,account.weekly.resetsAt,now);
    if(shares.length)store.transaction(()=>{for(const [thread,weekly] of shares)store.addUsage({thread,account:account.id,hour:hourOf(now),weekly});store.put(KIND,meter);});
  }
  // The account a conversation works on. A shared profile reports the one in use.
  accountOf(thread) {
    const {engine}=this,run=engine.runs().find(r=>r.threadId===thread.id&&activeStatuses.includes(r.status));if(run?.accountId)return run.accountId;
    const id=thread.modelSelection?.instanceId,source=engine.store.get('using',id)?.source||id;
    return engine.accounts().find(a=>a.instances.some(i=>i.id===source&&!i.shared))?.id||'';
  }
  // At every check of T3: each running conversation worked, or waited, since the last one.
  track(now=Date.now()) {
    this.start(now);
    const {store,t3,gate}=this.engine,last=this.clock.at,known=now-last<=GAP_MS,threads=t3.shell?.threads||[],roots=new Map();
    for(const t of threads.filter(isBusy)){const id=t.lineage?.rootThreadId||t.id;roots.set(id,[...(roots.get(id)||[]),t]);}
    // After a restart, hooks take a few seconds to ask again.
    const held=new Set([...gate.live(now).filter(w=>!w.use).map(w=>w.threadId),...(this.resumed||[])]);this.resumed=null;
    for(const [id,members] of known?roots:[]){
      const starts=members.map(t=>Date.parse(t.activityRunStartedAt||t.latestRunStartedAt)).filter(Number.isFinite);
      const ms=now-Math.max(last,starts.length?Math.min(...starts):0);if(ms<=0)continue;
      // An agent's own conversations count with the one that opened them, once.
      const working=members.filter(t=>!held.has(t.id)&&!t.hasPendingApprovals&&!t.hasPendingUserInput).sort((a,b)=>(b.id===id)-(a.id===id));
      const accounts=[...new Set((working.length?working:members).map(t=>this.accountOf(t)))];
      if(working.length)for(const account of accounts)if(account)work(this.meter(account),id,ms,now);
      const key=JSON.stringify([id,accounts[0],hourOf(now)]),time=this.times.get(key)||{worked:0,held:0};
      time[working.length?'worked':'held']+=ms;this.times.set(key,time);
      const main=threads.find(t=>t.id===id)||members[0],title=main.title||'Conversation',saved=store.get('titles',id);
      if(saved?.title!==title)store.put('titles',{id,title,projectId:main.projectId});
    }
    Object.assign(this.clock,{at:now,held:[...held]});if(now-this.flushedAt>=FLUSH_MS)this.flush(now);
  }
  flush(now=Date.now()) {
    const {store}=this.engine;if(!this.clock)return;
    store.transaction(()=>{
      for(const [key,time] of this.times){const [thread,account,hour]=JSON.parse(key);store.addUsage({thread,account,hour,...time});}
      for(const meter of this.meters.values())store.put(KIND,meter);store.put(KIND,this.clock);
    });
    this.times.clear();this.flushedAt=now;
  }
}
