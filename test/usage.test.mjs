import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './support.mjs';
import {Usage,read,work} from '../server/usage.mjs';
import {byConversation,duration,firstHour,periodLabel,periods,points,scale,usageOf} from '../src/usage.mjs';

const MIN=60000,T0=Date.UTC(2030,0,2,9),RESET=new Date(T0+5*86400000).toISOString(),iso=t=>new Date(t).toISOString();
const thread=(id,x={})=>({id,title:id.toUpperCase(),projectId:'repo',modelSelection:{instanceId:'i'},session:{status:'running'},latestRunStartedAt:iso(T0),...x});
function setup(...threads){
  const f=fixture();f.t3.shell.threads=threads;f.usage=f.engine.usage;f.usage.start(T0);
  f.hold=(id,now,x={})=>f.engine.gate.waiters.set('h-'+id,{threadId:id,since:now,lastSeen:now,...x});
  // One check per minute, like a slow service. Hooks keep asking while they wait.
  f.run=(from,minutes,each=()=>{})=>{for(let m=1;m<=minutes;m++){const now=T0+(from+m)*MIN;for(const w of f.engine.gate.waiters.values())w.lastSeen=now;each(now,m);f.usage.track(now);}f.usage.flush(T0+(from+minutes)*MIN);};
  f.quota=(used,minute,resetsAt=RESET)=>f.usage.measure({...f.a,weekly:{usedPercent:used,resetsAt}},T0+minute*MIN);
  f.of=id=>usageOf(f.store.usageTotals(),[id]);f.close=()=>f.store.close();
  return f;
}

test('time on hold is not work, even though the turn of T3 keeps running',()=>{
  const f=setup(thread('x'));try{
    f.run(0,30);f.hold('x',T0+30*MIN);f.run(30,150);f.engine.gate.waiters.clear();f.run(180,20);
    assert.deepEqual([f.of('x').worked,f.of('x').held],[50*MIN,150*MIN]);
    // A change of account takes a few seconds and is work. A question to the user is not.
    f.hold('x',T0+200*MIN,{use:'j'});f.run(200,5);f.engine.gate.waiters.clear();
    f.t3.shell.threads=[thread('x',{hasPendingApprovals:true})];f.run(205,7);
    f.t3.shell.threads=[{...thread('x'),session:{status:'ready'}}];f.run(212,60);
    assert.deepEqual([f.of('x').worked,f.of('x').held],[55*MIN,157*MIN]);
  }finally{f.close();}
});
test('a turn counts from its start, a sleeping computer does not count, and a restart loses nothing',()=>{
  const f=setup(thread('x',{latestRunStartedAt:iso(T0+50000)}));try{
    f.run(0,1);assert.equal(f.of('x').worked,10000);
    f.usage.track(T0+600*MIN);f.usage.flush(T0+600*MIN);assert.equal(f.of('x').worked,10000);
    f.hold('x',T0+601*MIN);f.usage.track(T0+601*MIN);f.usage.flush(T0+601*MIN);
    f.engine.gate.waiters.clear();const again=new Usage(f.engine);again.track(T0+603*MIN);again.flush(T0+603*MIN);
    assert.equal(f.of('x').held,3*MIN);assert.equal(f.store.usageTotals().length,1);
  }finally{f.close();}
});
test("an agent's own conversations count with the one that opened them, once",()=>{
  const f=setup(thread('x'),thread('child',{lineage:{rootThreadId:'x'}}));try{
    f.hold('x',T0);f.run(0,10);assert.equal(f.of('x').worked,10*MIN);assert.equal(f.of('child'),null);
    f.quota(0,10);f.quota(4,11);assert.equal(f.of('x').weekly,4);
  }finally{f.close();}
});
test('a step of the weekly quota is shared by working time and goes elsewhere when nothing worked',()=>{
  const f=setup(thread('x'),thread('y'));try{
    f.quota(10,0);f.hold('y',T0);f.run(0,20);f.engine.gate.waiters.clear();f.run(20,10);
    f.quota(10,30);f.quota(14,30);
    assert.equal(f.of('x').weekly,3);assert.equal(f.of('y').weekly,1);
    // Work that ended just before the reading still pays. Hours later, someone else spent it.
    f.run(30,5);f.t3.shell.threads=[];f.quota(15,45);f.quota(18,200);
    assert.equal(f.of('x').weekly+f.of('y').weekly,5);
    const all=f.store.usage();assert.equal(all.filter(r=>!r.thread).reduce((n,r)=>n+r.weekly,0),3);
    assert.equal(all.reduce((n,r)=>n+r.weekly,0),8);
  }finally{f.close();}
});
test('resets, corrections and late work are read correctly',()=>{
  const day=86400000,at=n=>iso(T0+n*day),m={work:{}},spent=(used,reset,now=T0)=>read(m,used,reset,now).reduce((n,[,p])=>n+p,0);
  assert.deepEqual([spent(40,at(1)),spent(41,at(1)),spent(40,at(1)),spent(41,at(1)),spent(43,iso(T0+day+60000))],[0,1,0,0,2]);
  // A new week, an early reset with the same date, then an unused week whose dates move.
  assert.deepEqual([spent(2,at(8)),spent(90,at(8)),spent(3,at(8)),spent(0,at(15)),spent(0,at(16)),spent(1,at(17))],[2,88,3,0,0,1]);
  work(m,'x',MIN,T0);assert.deepEqual(read(m,2,at(17),T0+19*MIN),[['x',1]]);
  work(m,'x',MIN,T0);assert.deepEqual(read(m,3,at(17),T0+21*MIN),[['',1]]);
  work(m,'x',MIN,T0);work(m,'y',MIN,T0+60*MIN);assert.deepEqual(read(m,4,at(17),T0+61*MIN),[['y',1]]);
});
test('the previous week, reported again around a reset, is not counted twice',()=>{
  const at=(d,m=0)=>iso(T0+d*86400000+m*MIN),m={work:{}},spent=(used,reset,minute)=>read(m,used,reset,T0+minute*MIN).reduce((n,[,p])=>n+p,0);
  // Real sequence: 99%, unused week, 99% again for three minutes, then the new week starts.
  assert.deepEqual([[98,at(4),0],[99,at(4),1],[0,at(7),2],[99,at(4),3],[99,at(4),5],[0,at(7,6),6],[1,at(7,70),70],[3,at(7,70),90]].map(x=>spent(...x)),[0,1,0,0,0,0,1,2]);
  // A date that really moved back is accepted after half an hour, without counting its past.
  assert.deepEqual([[40,at(5),100],[41,at(5),120],[41,at(5),131],[43,at(5),140]].map(x=>spent(...x)),[0,0,0,2]);
});
test('a shared profile pays on the account in use, and a managed turn on its own',()=>{
  const f=setup(thread('x',{modelSelection:{instanceId:'pool'}}));try{
    const pool={id:'pool',driver:'codex',shared:['i','j'],models:[]},b={...structuredClone(f.a),id:'b',instances:[{...f.a.instances[0],id:'j'},pool]};
    f.a.instances.push(pool);f.t3.accounts.push(b);const x=f.t3.shell.threads[0];
    assert.equal(f.usage.accountOf(x),'');
    for(const [source,id] of [['i','a'],['j','b']]){f.store.put('using',{id:'pool',source});assert.equal(f.usage.accountOf(x),id);}
    f.store.put('runs',{id:'r',threadId:'x',accountId:'a',status:'running',startedAt:iso(T0)});assert.equal(f.usage.accountOf(x),'a');
  }finally{f.close();}
});
test('the first start counts the quota already spent, without a conversation',()=>{
  const f=fixture();try{
    for(const [m,used] of [[0,5],[1,7],[70,10],[80,10]])f.store.sample({id:'a',checkedAt:iso(T0+m*MIN),weekly:{usedPercent:used,resetsAt:RESET}});
    f.engine.usage.measure({...f.a,weekly:{usedPercent:11,resetsAt:RESET}},T0+90*MIN);
    assert.deepEqual(f.store.usage().map(r=>[r.thread,r.hour.slice(11),r.weekly]),[['','09',2],['','10',4]]);
    new Usage(f.engine).start(T0+91*MIN);assert.equal(f.store.usage().length,2);
  }finally{f.store.close();}
});
test('the tick records the work and the state shows it',async()=>{
  const f=fixture();try{
    f.store.put('settings',{id:'global',mode:'paused',pollSeconds:60});f.t3.shell.threads=[thread('x',{latestRunStartedAt:iso(Date.now()-3600000)})];
    await f.engine.tick();f.engine.usage.clock.at-=5*MIN;await f.engine.tick();f.engine.usage.flush();
    const [row]=f.engine.snapshot().usage;assert.equal(row.thread,'x');assert.ok(Math.abs(row.worked-5*MIN)<2000);assert.equal(f.store.get('titles','x').title,'X');
  }finally{f.store.close();}
});

test('the chart groups hours by local day and week',()=>{
  // 23:00 UTC on 31 December is already 1 January in Paris, a Tuesday in 2030.
  const now=Date.parse('2030-01-02T09:30:00Z'),row=(hour,weekly,thread='x',account='a')=>({hour,thread,account,weekly,worked:weekly*MIN,held:0});
  const rows=[row('2029-12-20T12',1),row('2029-12-31T22',2),row('2029-12-31T23',3),row('2030-01-02T08',4,'')];
  const sums=view=>Object.fromEntries(periods(view,rows,now).map(p=>[p.key,p.rows.reduce((n,r)=>n+r.weekly,0)]));
  const days=sums('days');assert.equal(Object.keys(days).length,14);assert.deepEqual([days['2029-12-20'],days['2029-12-31'],days['2030-01-01'],days['2030-01-02']],[1,2,3,4]);
  assert.deepEqual(sums('weeks'),{'2029-12-03':0,'2029-12-10':0,'2029-12-17':1,'2029-12-24':0,'2029-12-31':9});
  assert.equal(Object.keys(sums('hours')).length,24);assert.equal(sums('hours')['2030-01-02T08'],4);
  assert.equal(periods('days',[rows[3]],now).length,7);assert.equal(periods('days',[],now).length,7);
  assert.ok(firstHour('days',now)<='2029-12-19T23');assert.equal(firstHour('hours',now),'2030-01-01T10');
  assert.equal(periodLabel('weeks','2029-12-31',true),'31 Dec – 6 Jan');assert.equal(periodLabel('hours','2030-01-02T08'),'09:00');
  assert.deepEqual(byConversation(rows,[{id:'x',title:'Long'}]).map(c=>[c.title,c.weekly]),[['Long',6],['Other',4]]);
  assert.deepEqual([duration(50*MIN),duration(372*MIN),points(24.4),points(3.25),points(.01),points(0)],['50 min','6 h 12 min','24%','3.3%','<0.1%','0%']);
  assert.deepEqual([scale(0),scale(3),scale(84),scale(130)],[[0,.5],[0,1,2,3],[0,25,50,75,100],[0,50,100,150]]);
});
