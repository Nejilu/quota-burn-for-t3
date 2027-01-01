// One T3 profile shared by several Codex accounts. `hooks/relay.mjs` runs its Codex
// and changes account between two model requests, when a hook asks for it.
import { plan } from './planner.mjs';

// The profile lists its accounts in this variable, as profile=codex-home pairs.
// Only the profile names are used here.
export function sharedProfiles(value) {
  const ids=String(value||'').split(',').map(part=>part.split('=')[0].trim()).filter(Boolean);
  return ids.length>1&&new Set(ids).size===ids.length?ids:null;
}
export const sharedInstance=(accounts,id)=>accounts.flatMap(a=>a.instances||[]).find(i=>i.id===id&&i.shared)||null;
// The accounts behind a shared profile, each with the T3 profile that signs it in.
export function sharedAccounts(accounts,id) {
  return (sharedInstance(accounts,id)?.shared||[]).map(source=>({source,account:accounts.find(a=>a.instances.some(i=>i.id===source))})).filter(m=>m.account);
}
// The new account may have to read the whole conversation again, without its cache.
// Do not do it for a nearly empty session: a long one can cost 7% of a Plus session.
export const SWITCH_ROOM=10;
// After a wait, continue on the same account when its own reset is close. Each account
// then serves two sessions in a row, with half as many changes. Without a wait, only a
// reset within a few minutes is worth it.
const STAY_MS=3600000,SHORT_WAIT_MS=300000;
export const staysOn=(reset,waited,now=Date.now())=>Date.parse(reset)-now<=(waited?STAY_MS:SHORT_WAIT_MS);
export const sessionRoom=(account,keep)=>account.session?100-account.session.usedPercent-keep:100;

// A confirmed single turn ignores the schedule, not the limits.
export function singleTurnBlock(account,policy) {
  const decision=plan(account,policy);
  return ['paused','auth','unknown','stale','reserve','session'].includes(decision.code)?decision.reason:null;
}

// Other accounts of a managed run, with what the scheduler would do with each one.
export function otherAccounts(engine,run) {
  const accounts=engine.accounts(),members=sharedAccounts(accounts,run.instanceId);
  if(members.length<2||!members.some(m=>m.account.id===run.accountId))return [];
  return members.filter(m=>m.account.id!==run.accountId&&!engine.gate?.failed(m.source)).map(m=>{
    const policy=engine.policy(m.account.id),decision=run.single?plan(m.account,policy):engine.decisionFor(m.account,engine.store.get('projects',run.projectId));
    const allowed=run.single?!singleTurnBlock(m.account,policy):decision.shouldRun;
    return {...m,campaignId:decision.campaignId||null,decision,ready:allowed&&sessionRoom(m.account,policy.sessionReserve)>=SWITCH_ROOM};
  });
}
export const nextAccount=(engine,run)=>otherAccounts(engine,run).filter(m=>m.ready).sort((a,b)=>Date.parse(a.decision.deadline)-Date.parse(b.decision.deadline))[0]||null;
// The earliest of several reset dates.
export function earliest(...dates){const times=dates.map(d=>Date.parse(d)).filter(Number.isFinite);return times.length?new Date(Math.min(...times)).toISOString():null;}
