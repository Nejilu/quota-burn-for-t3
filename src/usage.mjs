// Statistics measured by Quotaburn: one row per hour, conversation and account.
const HOUR=3600000,zone='Europe/Paris';
const local=new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'});
const startOf=hour=>Date.parse(`${hour}:00:00Z`),hourOf=t=>new Date(t).toISOString().slice(0,13);
const shift=(day,n)=>new Date(Date.parse(day)+n*24*HOUR).toISOString().slice(0,10);
const monday=day=>shift(day,-((new Date(day).getUTCDay()+6)%7));
const sum=(rows,key)=>rows.reduce((total,r)=>total+r[key],0);

export const views={hours:{label:'Hours',count:24,least:24},days:{label:'Days',count:14,least:7},weeks:{label:'Weeks',count:12,least:5}};
export const duration=ms=>{const m=Math.round(ms/60000);return m>=60?`${Math.floor(m/60)} h ${m%60} min`:`${m} min`;};
// Small shares keep one decimal: a whole point is a lot for a short conversation.
export const points=n=>n>=10?`${Math.round(n)}%`:n>=.05?`${Math.round(n*10)/10}%`:n>0?'<0.1%':'0%';

export function total(rows) {
  const accounts=new Map();for(const r of rows)accounts.set(r.account,(accounts.get(r.account)||0)+r.weekly);
  return {weekly:sum(rows,'weekly'),worked:sum(rows,'worked'),held:sum(rows,'held'),accounts:Object.fromEntries(accounts)};
}
export const usageOf=(rows,threads)=>{const mine=(rows||[]).filter(r=>threads.includes(r.thread));return mine.length?total(mine):null;};

// The most expensive conversation first, then the quota spent without a known one.
export function byConversation(rows,titles=[]) {
  const threads=new Map();for(const r of rows)threads.set(r.thread,[...(threads.get(r.thread)||[]),r]);
  return [...threads].map(([id,own])=>({id,title:id?titles.find(t=>t.id===id)?.title||'Conversation':'Other',...total(own)}))
    .filter(c=>c.weekly||c.worked||c.held).sort((a,b)=>!a.id-!b.id||b.weekly-a.weekly||b.worked-a.worked);
}

const keys={
  hours:(now,n)=>hourOf(now-n*HOUR),
  days:(now,n)=>shift(local.format(now),-n),
  weeks:(now,n)=>shift(monday(local.format(now)),-7*n),
};
export const periodOf=(view,hour)=>view==='hours'?hour:view==='days'?local.format(startOf(hour)):monday(local.format(startOf(hour)));
// The first hour to ask for, with a day of margin for the time zone.
export const firstHour=(view,now)=>view==='hours'?keys.hours(now,views.hours.count-1):hourOf(Date.parse(keys[view](now,views[view].count-1))-24*HOUR);
// Every period up to now, without the empty ones before the first reading.
export function periods(view,rows,now) {
  const {count,least}=views[view],all=Array.from({length:count},(_,i)=>({key:keys[view](now,count-1-i),rows:[]})),index=new Map(all.map(p=>[p.key,p]));
  for(const r of rows)index.get(periodOf(view,r.hour))?.rows.push(r);
  const first=all.findIndex(p=>p.rows.length);
  return all.slice(Math.min(first<0?count:first,count-least));
}
export function periodLabel(view,key,long=false) {
  if(view==='hours')return new Intl.DateTimeFormat('en-GB',{timeZone:zone,...(long?{weekday:'short',day:'numeric',month:'short'}:{}),hour:'2-digit',minute:'2-digit'}).format(startOf(key));
  const day=d=>new Intl.DateTimeFormat('en-GB',{timeZone:'UTC',...(view==='days'?{weekday:'short'}:{}),day:'numeric',...(view==='days'&&!long?{}:{month:'short'})}).format(Date.parse(d));
  return view==='weeks'&&long?`${day(key)} – ${day(shift(key,6))}`:day(key);
}
export function scale(highest) {
  const step=[.5,1,2,5,10,20,25,50,100,200,500].find(s=>highest/s<=4)||1000;
  return Array.from({length:Math.max(1,Math.ceil(highest/step-1e-9))+1},(_,i)=>i*step);
}
