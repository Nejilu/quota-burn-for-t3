import test from 'node:test';
import assert from 'node:assert/strict';
import {plan,weeklyKeep} from '../server/planner.mjs';
import {weekPlan} from '../server/week.mjs';
import {policySchema,defaultPolicy} from '../server/schema.mjs';
import {fixture} from './support.mjs';

const hour=3600000,day=24*hour,start=Date.parse('2026-12-28T00:00:00Z'),reset=start+7*day,iso=t=>new Date(t).toISOString();
const account=(now,used,extra={})=>({id:'a',driver:'codex',authStatus:'authenticated',checkedAt:iso(now),
  session:{usedPercent:0,resetsAt:iso(now+5*hour),windowDurationMins:300},weekly:{usedPercent:used,resetsAt:iso(reset),windowDurationMins:10080},...extra});
const policy=(weeklyParts,extra={})=>policySchema.parse({weeklyReserve:0,sessionReserve:0,anticipationMinutes:0,weeklyParts,...extra});
const halves=policy([{share:50,when:'start'},{share:50,when:'end'}]);
const at=(p,offset,used,extra)=>plan(account(start+offset,used,extra),p,null,start+offset);

test('the default plan keeps one share before the reset',()=>{
  assert.deepEqual(defaultPolicy().weeklyParts,[{share:100,when:'end',hours:0}]);
  const p=policy(undefined);
  assert.equal(at(p,day,0).shouldRun,false);assert.equal(at(p,6.9*day,0).shouldRun,true);
});
test('half is used at the start and half before the reset',()=>{
  const first=at(halves,hour,10);
  assert.equal(first.shouldRun,true);assert.equal(first.target,50);assert.equal(first.budget,40);assert.match(first.reason,/up to 50%/);
  const middle=at(halves,2*day,50);
  assert.equal(middle.shouldRun,false);assert.equal(middle.budget,50);
  // 50 points need a bit more than three windows of 16 points.
  assert.ok(Date.parse(middle.nextAt)>reset-20*hour&&Date.parse(middle.nextAt)<reset-10*hour,middle.nextAt);
  const last=at(halves,6.9*day,50);
  assert.equal(last.shouldRun,true);assert.equal(last.target,100);
});
test('an early provider reset opens the first share again',()=>{
  const now=start+3*day,fresh={...account(now,0),weekly:{usedPercent:0,resetsAt:iso(now+7*day),windowDurationMins:10080}};
  assert.equal(plan(fresh,halves,null,now).target,50);
});
test('usage from any client counts toward a share',()=>{
  assert.equal(at(halves,day,62).shouldRun,false);assert.equal(at(halves,day,62).budget,38);
});
test('several shares open at their own time',()=>{
  const p=policy([{share:40,when:'end'},{share:20,when:'after',hours:48},{share:30,when:'start'},{share:10,when:'after',hours:96}]);
  assert.deepEqual(weekPlan(account(start,0),p,start).parts.map(x=>[x.from,x.to]),[[0,30],[30,50],[50,60],[60,100]]);
  assert.equal(at(p,hour,30).shouldRun,false);assert.equal(at(p,hour,30).nextAt,iso(start+48*hour));
  assert.match(at(p,hour,30).reason,/next weekly share/);
  assert.equal(at(p,49*hour,30).target,50);
  assert.equal(at(p,49*hour,55).nextAt,iso(start+96*hour));
});
test('shares below 100% leave the rest unused',()=>{
  const p=policy([{share:30,when:'start'},{share:20,when:'after',hours:24}]);
  assert.equal(at(p,2*day,20).target,50);
  const done=at(p,6.9*day,50);assert.equal(done.shouldRun,false);assert.equal(done.code,'reserve');assert.equal(done.reason,'Weekly plan completed.');
});
test('the weekly reserve still limits the last share',()=>{
  const p=policy([{share:50,when:'start'},{share:50,when:'end'}],{weeklyReserve:10});
  assert.equal(at(p,6.95*day,60).target,90);assert.equal(at(p,6.95*day,90).reason,'Weekly reserve reached.');
});
test('the session reserve and an unopened week follow the usual rules',()=>{
  assert.equal(at(halves,hour,10,{session:{usedPercent:100,resetsAt:iso(start+4*hour),windowDurationMins:300}}).code,'session');
  const now=start;assert.equal(plan({...account(now,0),weekly:{usedPercent:0,resetsAt:null}},halves,null,now).target,50);
});
test('a running goal stops at its share, and never carries it into a new week',()=>{
  const run={},now=start+hour;
  assert.equal(weeklyKeep(run,account(now,10),halves,now),50);
  assert.equal(weeklyKeep(run,account(now,50),halves,now),50);
  const late=start+6.9*day,end={};
  assert.equal(weeklyKeep(end,account(late,50),halves,late),0);
  // Less work remains than expected: the started share still continues.
  assert.equal(weeklyKeep(end,account(late,97),halves,late),0);
  const next=reset+hour,fresh={...account(next,1),weekly:{usedPercent:1,resetsAt:iso(reset+7*day),windowDurationMins:10080}};
  assert.equal(weeklyKeep(end,fresh,halves,next),50);
  const classic={week:{reset:iso(reset),target:100}};
  assert.equal(weeklyKeep(classic,fresh,policy(undefined),next),100);
});
test('campaigns and single turns ignore weekly shares',()=>{
  const now=start+hour;
  assert.equal(weeklyKeep({campaignId:'c'},account(now,60),halves,now),0);assert.equal(weeklyKeep({single:true},account(now,60),halves,now),0);
  const c={enabled:true,status:'ready',mode:'immediate',startsAt:iso(start),weeklyReserve:5,sessionReserve:5,maxPoints:null};
  assert.equal(plan(account(now,60),halves,c,now).shouldRun,true);
});
test('invalid plans are refused',()=>{
  for(const parts of [[],[{share:60,when:'start'},{share:50,when:'end'}],[{share:10,when:'start'},{share:10,when:'start'}],[{share:10,when:'after',hours:168}],[{share:0,when:'end'}]])
    assert.throws(()=>policy(parts));
});
test('a managed goal uses the first share, stops, and starts again when the provider resets the week',async()=>{
  const f=fixture(),stops=()=>f.commands.filter(c=>c.type==='run.interrupt').length;
  try{
    f.engine.requireWatchdog=false;f.engine.setPolicy('a',{weeklyParts:[{share:50,when:'start'},{share:50,when:'end'}]});
    f.a.weekly={usedPercent:10,resetsAt:new Date(Date.now()+6*day).toISOString(),windowDurationMins:10080};
    await f.engine.tick();assert.equal(f.engine.runs()[0].status,'running');assert.equal(f.engine.runs()[0].week.target,50);
    f.a.weekly.usedPercent=49;await f.engine.tick();assert.equal(stops(),0);
    f.a.weekly.usedPercent=50;await f.engine.tick();assert.equal(stops(),1);assert.equal(f.engine.runs()[0].stopReason,'Weekly share used.');
    await f.engine.tick();assert.equal(f.engine.runs()[0].status,'interrupted');assert.equal(f.store.get('projects','p').state,'ready');
    f.store.put('projects',{...f.store.get('projects','p'),nextEligibleAt:null});await f.engine.tick();assert.equal(f.engine.runs().length,1,'the second share waits');
    f.a.weekly={usedPercent:0,resetsAt:new Date(Date.now()+7*day).toISOString(),windowDurationMins:10080};
    await f.engine.tick();assert.equal(f.engine.runs().length,2);
  }finally{f.close?.();}
});
