import { unstarted } from './providers.mjs';

const HOUR=3600000,WEEK_MINUTES=10080,NEW_WEEK_MS=1800000;
const order={start:0,after:1,end:2};
const round=x=>Math.round(x*10)/10;

// Shares are cumulative and measured on the account's real usage: after 50% and
// 30%, the account may reach 80% used, whoever used it.
export function weekPlan(account,policy,now=Date.now()) {
  const used=account.weekly.usedPercent,cap=100-policy.weeklyReserve,length=(account.weekly.windowDurationMins||WEEK_MINUTES)*60000;
  const reset=unstarted(account.weekly)?now+length:Date.parse(account.weekly.resetsAt),start=reset-length;
  let sum=0;
  const parts=[...policy.weeklyParts].sort((a,b)=>order[a.when]-order[b.when]||a.hours-b.hours).map(p=>{
    const from=Math.min(sum,cap);sum=round(sum+p.share);const to=Math.min(sum,cap);
    const at=p.when==='end'?null:p.when==='start'?start:start+p.hours*HOUR;
    return {share:p.share,when:p.when,hours:p.hours,from,to,at:at===null?null:new Date(at).toISOString(),opened:p.when==='start'||at!==null&&at<=now};
  });
  const open=parts.filter(p=>p.opened).at(-1)?.to||0,total=Math.min(sum,cap);
  const current=parts.findIndex(p=>used<p.to);
  // A share already covered by usage needs no start of its own.
  const next=parts.find(p=>p.at&&!p.opened&&p.to>used)||null;
  return {used,open,total,parts,current,next,hasEnd:parts.some(p=>p.when==='end'),reset};
}

// A provider may move the reset date slightly, or report none before the first request.
export const sameWeek=(before,after)=>!before||!!after&&Date.parse(after)-Date.parse(before)<NEW_WEEK_MS;
