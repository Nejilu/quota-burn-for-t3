import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {copyFile,mkdtemp,mkdir,readFile,rm,stat,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {PassThrough} from 'node:stream';
import {fixture} from './support.mjs';
import {T3Adapter} from '../server/t3.mjs';
import {sharedProfiles} from '../server/shared.mjs';
import {Relay,parseAccounts} from '../hooks/relay.mjs';
import {askRelay,runHook} from '../hooks/hook.mjs';
import {conversationChoices,conversations,goalProfiles,primaryInstance,profileAccounts,project,recentPace,threadAccount,toggleProfile,weeklyPace} from '../src/accounts.mjs';

const later=h=>new Date(Date.now()+h*3600000).toISOString(),now=()=>new Date().toISOString();
// Accounts A and B behind one profile named pool.
function pair(){
  const f=fixture(),pool={id:'pool',name:'Shared',driver:'codex',nativeGoals:true,shared:['i','j'],models:[{id:'m',options:[]}]};
  const b={...structuredClone(f.a),id:'b',name:'B',instances:[{...f.a.instances[0],id:'j'},pool]};b.session.resetsAt=later(3);
  f.a.instances.push(pool);f.a.session.resetsAt=later(2);f.t3.accounts.push(b);f.b=b;
  for(const id of ['a','b'])f.store.put('policies',{id,weeklyParts:[{share:100,when:'start',hours:0}]});
  f.store.put('projects',{...f.store.get('projects','p'),instanceIds:['pool']});
  f.read=()=>{for(const a of [f.a,b])a.checkedAt=now();};
  f.ask=(account,extra={})=>f.engine.gate.decide({provider:'codex',session:'session-'+f.engine.runs()[0].threadId,id:'hook-1',account,...extra});
  f.stops=()=>f.commands.filter(c=>c.type==='run.interrupt').length;f.sent=()=>f.commands.filter(c=>c.type==='message.dispatch').length;
  return f;
}
async function started(){const f=pair();await f.launch();await f.engine.pollRuns();assert.deepEqual(await f.ask('i'),{hold:false});return f;}

test('a goal changes account at the session limit, in the same turn',async()=>{
  const f=await started();try{
    f.a.session.usedPercent=98;await f.engine.pollRuns();
    assert.equal(f.engine.runs()[0].accountId,'b');assert.equal(f.engine.runs()[0].status,'running');
    assert.deepEqual(await f.ask('i'),{hold:true,until:null,account:'j'});
    assert.deepEqual(await f.ask('j'),{hold:false});
    // And back, once B is spent and A has started a new session.
    f.b.session.usedPercent=98;f.a.session={usedPercent:0,resetsAt:later(5),windowDurationMins:300};await f.engine.pollRuns();
    assert.equal((await f.ask('j')).account,'i');assert.deepEqual(await f.ask('i'),{hold:false});
    assert.equal(f.stops(),0);assert.equal(f.sent(),1);
    assert.equal(f.store.events().filter(e=>e.kind==='account').length,2);
  }finally{f.close();}
});

test('a single turn changes account too, outside the schedule of the other one',async()=>{
  const f=pair();try{
    for(const id of ['a','b'])f.store.put('policies',{id,weeklyParts:[{share:100,when:'end',hours:0}]});
    await f.launch({single:true});await f.engine.pollRuns();assert.deepEqual(await f.ask('i'),{hold:false});
    f.a.session.usedPercent=98;await f.engine.pollRuns();assert.equal((await f.ask('i')).account,'j');assert.deepEqual(await f.ask('j'),{hold:false});assert.equal(f.stops(),0);
  }finally{f.close();}
});

test('a manual pause in a shared profile waits without changing account, and shows once',async()=>{
  const f=pair(),ask=account=>f.engine.gate.decide({provider:'codex',session:'my-session',id:'h',account});try{
    f.threads.set('mine',{thread:{id:'mine',projectId:'repo',modelSelection:{instanceId:'pool'},activeProviderThreadId:'pt'},runs:[{id:'r',ordinal:1,status:'running'}],messages:[],nodes:[],providerThreads:[{id:'pt',goal:null,nativeThreadRef:{nativeId:'my-session'}}],providerTurns:[],runtimeRequests:[]});
    f.t3.shell.threads=[{id:'mine',title:'My work',projectId:'repo',modelSelection:{instanceId:'pool'},session:{status:'running'}}];
    const cards=()=>{const s=f.engine.snapshot();return goalProfiles(s.accounts).map(p=>conversations(s,p));};
    assert.deepEqual(cards().map(c=>c.running.length),[0,0,1]);
    f.a.session.usedPercent=98;f.engine.gate.pause('mine');assert.equal(cards()[2].running[0].pausing,true);
    assert.deepEqual(await ask('i'),{hold:true,until:f.a.session.resetsAt});
    assert.deepEqual(cards().map(c=>c.held.length),[0,0,1]);assert.equal(cards()[2].running.length,0);
    f.a.session.usedPercent=0;f.engine.gate.release('mine');assert.deepEqual(await ask('i'),{hold:false});
  }finally{f.close();}
});

test('a goal waits for the first account to reset when both are at their limit',async()=>{
  const f=await started();try{
    f.a.session.usedPercent=98;f.b.session.usedPercent=98;await f.engine.pollRuns();
    assert.deepEqual(await f.ask('i'),{hold:true,until:f.a.session.resetsAt});await f.engine.pollRuns();
    assert.equal(f.engine.runs()[0].status,'held');assert.equal(f.engine.runs()[0].accountId,'a');
    f.b.session={usedPercent:0,resetsAt:later(5),windowDurationMins:300};await f.engine.pollRuns();
    assert.equal((await f.ask('i')).account,'j');assert.deepEqual(await f.ask('j'),{hold:false});assert.equal(f.stops(),0);
  }finally{f.close();}
});

test('a spent week moves a goal to the other account, waits for its session, or stops when both are spent',async()=>{
  let f=await started();try{f.a.weekly.usedPercent=99;await f.engine.pollRuns();assert.equal(f.engine.runs()[0].accountId,'b');assert.equal(f.stops(),0);}finally{f.close();}
  f=await started();try{
    f.a.weekly.usedPercent=99;f.b.session.usedPercent=98;await f.engine.pollRuns();assert.equal(f.stops(),0);
    assert.deepEqual(await f.ask('i'),{hold:true,until:f.b.session.resetsAt});
  }finally{f.close();}
  f=await started();try{f.a.weekly.usedPercent=99;f.b.weekly.usedPercent=99;await f.engine.pollRuns();assert.equal(f.stops(),1);}finally{f.close();}
});

test('a goal never uses an account that is paused, unread or nearly empty',async()=>{
  for(const act of [f=>f.engine.setPolicy('b',{paused:true}),f=>{f.b.checkedAt=new Date(Date.now()-900000).toISOString();},f=>{f.b.session.usedPercent=92;}]){
    const f=await started();try{await act(f);f.a.session.usedPercent=98;await f.engine.pollRuns();assert.equal(f.engine.runs()[0].accountId,'a');assert.equal((await f.ask('i')).account,undefined);}finally{f.close();}
  }
});

test('a refused change is reported once and the goal stays on hold',async()=>{
  const f=await started();try{
    f.a.session.usedPercent=98;await f.engine.pollRuns();assert.equal((await f.ask('i')).account,'j');
    for(let i=0;i<3;i++){const answer=await f.ask('i',{failed:'j'});assert.equal(answer.hold,true);assert.equal(answer.account,undefined);await f.engine.pollRuns();}
    assert.equal(f.stops(),0);assert.equal(f.store.events().filter(e=>e.level==='error').length,1);
  }finally{f.close();}
});

test('a new goal turn starts on the account the scheduler chose',async()=>{
  const f=pair();try{f.a.session.usedPercent=98;await f.engine.tick();assert.equal(f.engine.runs()[0].accountId,'b');assert.equal((await f.ask('i')).account,'j');assert.deepEqual(await f.ask('j'),{hold:false});}finally{f.close();}
});

test('your own conversation in a shared profile changes account or waits, without the hold option',async()=>{
  const f=pair();f.engine.setProfile('pool',{stay:false});try{
    await f.t3.dispatch({type:'thread.create',threadId:'mine',projectId:'repo',modelSelection:{instanceId:'pool'}});
    f.t3.shell.threads=[{id:'mine',title:'Mine',projectId:'repo',modelSelection:{instanceId:'pool'},session:{status:'running'}}];
    const ask=(account,id='h')=>f.engine.gate.decide({provider:'codex',session:'session-mine',id,account});
    assert.deepEqual(await ask('i'),{hold:false});
    f.a.session.usedPercent=98;assert.deepEqual(await ask('i'),{hold:true,until:null,account:'j'});
    assert.deepEqual(await ask('j'),{hold:false});assert.match(f.store.events()[0].message,/Account changed to B: Mine/);f.b.name=f.a.name;assert.equal(f.engine.gate.name('j'),`${f.a.name} · j`);
    f.b.session.usedPercent=98;assert.deepEqual(await ask('j'),{hold:true,until:f.a.session.resetsAt});
    assert.equal(f.engine.snapshot().holds.length,1);
    f.a.session={usedPercent:0,resetsAt:later(5),windowDurationMins:300};assert.equal((await ask('j')).account,'i');
    f.a.session.usedPercent=98;await ask('j');f.engine.gate.release('mine');assert.deepEqual(await ask('j'),{hold:false});
    // The same accounts outside the shared profile keep their own setting.
    assert.deepEqual(await f.engine.gate.decide({provider:'codex',session:'session-mine',id:'x'}),{hold:false});
  }finally{f.close();}
});

// After a wait, each account of the shared profile serves two sessions in a row.
const mine=f=>{f.t3.shell.threads=[{id:'mine',title:'Mine',projectId:'repo',modelSelection:{instanceId:'pool'},session:{status:'running'}}];return f.t3.dispatch({type:'thread.create',threadId:'mine',projectId:'repo',modelSelection:{instanceId:'pool'}}).then(()=>account=>f.engine.gate.decide({provider:'codex',session:'session-mine',id:'h',account}));};
const fresh=()=>({usedPercent:0,resetsAt:later(5),windowDurationMins:300});
test('a conversation waits for its own account when both sessions start again close together',async()=>{
  const f=pair();try{
    const ask=await mine(f);f.a.session.resetsAt=later(2);f.b.session.resetsAt=later(2.5);
    f.a.session.usedPercent=98;assert.equal((await ask('i')).account,'j');assert.deepEqual(await ask('j'),{hold:false});
    // Both at their limit: B waits for its own reset, half an hour after A.
    f.b.session.usedPercent=98;assert.deepEqual(await ask('j'),{hold:true,until:f.b.session.resetsAt});
    f.a.session=fresh();f.b.session.resetsAt=later(.5);assert.deepEqual(await ask('j'),{hold:true,until:f.b.session.resetsAt});
    f.b.session=fresh();assert.deepEqual(await ask('j'),{hold:false});
    // Its second session is spent: A has a full one.
    f.b.session.usedPercent=98;assert.equal((await ask('j')).account,'i');
    assert.equal(f.engine.snapshot().profiles.pool.using,'b');assert.equal(f.engine.snapshot().profiles.pool.stay,true);
  }finally{f.close();}
});
test('a much later reset, a spent week or the other setting still changes account after a wait',async()=>{
  for(const change of [f=>{f.b.session.resetsAt=later(3);},f=>{f.b.weekly.usedPercent=99;},f=>f.engine.setProfile('pool',{stay:false})]){
    const f=pair();try{
      const ask=await mine(f);f.a.session.usedPercent=98;f.b.session.usedPercent=98;f.b.session.resetsAt=later(.5);assert.equal((await ask('j')).hold,true);
      await change(f);f.a.session=fresh();assert.equal((await ask('j')).account,'i');
    }finally{f.close();}
  }
  const f=pair();try{assert.throws(()=>f.engine.setProfile('i',{stay:true}),/shared/);}finally{f.close();}
});
test('a goal also keeps its account after a wait, and when its reset is minutes away',async()=>{
  const f=await started();try{
    f.a.session.resetsAt=later(1);f.b.session.resetsAt=later(.5);f.a.session.usedPercent=98;f.b.session.usedPercent=98;
    await f.engine.pollRuns();await f.ask('i');await f.engine.pollRuns();assert.equal(f.engine.runs()[0].status,'held');
    f.b.session=fresh();await f.engine.pollRuns();assert.equal(f.engine.runs()[0].accountId,'a');assert.deepEqual(await f.ask('i'),{hold:true,until:f.a.session.resetsAt});
    f.a.session=fresh();await f.engine.pollRuns();assert.deepEqual(await f.ask('i'),{hold:false});
    f.a.session={...fresh(),usedPercent:98,resetsAt:later(.05)};await f.engine.pollRuns();assert.equal(f.engine.runs()[0].accountId,'a');assert.equal(f.stops(),0);
  }finally{f.close();}
});
test('the quota Codex reports itself is used at once, for its own account only',async()=>{
  const f=pair();try{
    const ask=await mine(f),limits=(account,used,checkedAt=now())=>({account,checkedAt,primary:{usedPercent:used,windowDurationMins:300,resetsAt:Math.round(Date.parse(later(2))/1000)},secondary:{usedPercent:5,windowDurationMins:10080,resetsAt:Math.round(Date.parse(later(90))/1000)}});
    const send=(account,l)=>f.engine.gate.decide({provider:'codex',session:'session-mine',id:'h',account,limits:l});
    f.a.checkedAt=new Date(Date.now()-1000).toISOString();assert.deepEqual(await ask('i'),{hold:false});
    for(const bad of [limits('j',98),limits('i',180),limits('i','98'),limits('i',98,'no'),limits('i',98,later(1)),limits('i',98,later(-1))])assert.deepEqual(await send('i',bad),{hold:false});
    assert.equal((await send('i',limits('i',98))).account,'j');assert.equal(f.engine.snapshot().accounts[0].session.usedPercent,98);
    f.a.checkedAt=new Date(Date.now()+1000).toISOString();assert.equal(f.engine.accounts()[0].session.usedPercent,0,'a newer T3 reading wins');
  }finally{f.close();}
});

// T3 reads an account again on demand: `used` is what the provider counts by then.
function rereads(f,account,used=[]){
  const calls=[];f.t3.reread=async ids=>{calls.push(ids);await f.slow;if(f.down)throw Error('T3 is restarting');account.checkedAt=now();if(used.length)account.session.usedPercent=used.shift();};return calls;
}
const next=(f,account='i')=>f.engine.gate.decide({provider:'codex',session:'session-mine',id:'h'+Math.random(),account});
test('close to a limit, the quota is read again before each request',async()=>{
  const f=pair();try{
    await mine(f);const calls=rereads(f,f.a,[89,97]);f.b.session.usedPercent=98;
    f.a.session.usedPercent=80;assert.deepEqual(await next(f),{hold:false});assert.equal(calls.length,0);
    // The known quota leaves room. The request that just ended does not.
    f.a.session.usedPercent=89;assert.deepEqual(await next(f),{hold:false});
    assert.deepEqual(await next(f),{hold:true,until:f.a.session.resetsAt});assert.deepEqual(calls,[['i'],['i']]);
    assert.equal(f.engine.gate.list().length,1);
    // Resume ignores the limit until the reset: no more reading.
    f.engine.gate.release('mine');assert.deepEqual(await next(f),{hold:false});assert.equal(calls.length,2);
  }finally{f.close();}
});
test('a slow reading is not a hold, and a failed one never blocks the conversation',async()=>{
  const f=pair();try{
    await mine(f);let arrived;f.slow=new Promise(r=>{arrived=r;});const calls=rereads(f,f.a,[97]);f.b.session.usedPercent=98;f.a.session.usedPercent=92;
    const ask=()=>f.engine.gate.decide({provider:'codex',session:'session-mine',id:'same',account:'i'});
    assert.deepEqual(await ask(),{hold:true,until:null,checking:true});assert.equal(f.engine.gate.list().length,0);assert.equal(f.store.events().filter(e=>e.kind==='hold').length,0);
    arrived();assert.deepEqual(await ask(),{hold:true,until:f.a.session.resetsAt});assert.equal(calls.length,1,'one reading for one request');
    f.down=true;f.a.session.usedPercent=92;assert.deepEqual(await next(f),{hold:false});
  }finally{f.close();}
});
test('a conversation stops at its limit, never before it',async()=>{
  const f=pair();try{
    await mine(f);rereads(f,f.a,[90,93,96,97]);f.b.session.usedPercent=98;f.a.session.usedPercent=90;
    for(let i=0;i<3;i++)assert.deepEqual(await next(f),{hold:false});
    assert.deepEqual(await next(f),{hold:true,until:f.a.session.resetsAt});
  }finally{f.close();}
});
test('a goal is held on the new reading, before the scheduler sees it',async()=>{
  const f=await started();try{
    rereads(f,f.a,[97]);f.b.session.usedPercent=98;f.a.session.usedPercent=93;assert.deepEqual(await f.ask('i'),{hold:true,until:f.a.session.resetsAt});
    await f.engine.pollRuns();assert.equal(f.engine.runs()[0].status,'held');
    f.b.session=fresh();await f.engine.pollRuns();assert.equal((await f.ask('i')).account,'j');assert.equal(f.stops(),0);
  }finally{f.close();}
});

test('the interface lists every T3 conversation and explains what happens at a limit',()=>{
  const instance=(id,shared)=>({id,name:id,driver:'codex',shared}),pool=instance('pool',['i','j']),policy=(holdConversations=false)=>({holdConversations});
  const state={accounts:[{id:'a',name:'A',instances:[instance('i'),pool],policy:policy(),session:{usedPercent:40},weekly:{usedPercent:10}},{id:'b',name:'B',instances:[instance('j'),pool],policy:policy(true),weekly:{usedPercent:20}}],
    profiles:{pool:{stay:true,using:'b'}},t3Projects:[{id:'x',title:'X'},{id:'empty',title:'Empty'}],
    t3Threads:[{id:'1',projectId:'x',title:'Old',updatedAt:'2027-01-01'},{id:'2',projectId:'x',title:'Running',busy:true,updatedAt:'2027-01-02'},{id:'3',projectId:'x',title:'Used',goal:'Used',updatedAt:'2026-12-01'}]};
  const [group,...others]=conversationChoices(state);assert.equal(others.length,0);assert.deepEqual(group.items.map(t=>[t.title,t.taken]),[['Running',false],['Old',false],['Used',true]]);
  assert.equal(conversationChoices(state,{threadIds:['3']})[0].items[2].taken,false);
  assert.deepEqual(profileAccounts(state,['pool']).map(a=>[a.name,a.session,a.weekly,a.inUse]),[['A',60,90,false],['B',null,80,true]]);assert.equal(profileAccounts(state,['j'])[0].inUse,false);
});

test('T3 accounts own the shared profile, which reports no quota and exposes no path',async()=>{
  const window=(id,kind,usedPercent)=>({id,kind,usedPercent,resetsAt:later(3)});
  const provider=(instanceId,email,used)=>({instanceId,driver:'codex',enabled:true,installed:true,auth:{status:'authenticated',email},models:[],usageLimits:{checkedAt:now(),windows:[window('primary','session',used),window('secondary','weekly',used)]}});
  const t3=new T3Adapter({tokenFile:'/none',origin:'http://t3:3773'});
  const accounts=await t3.normalize({providers:[provider('codex','a@x',10),provider('second','b@x',20),provider('pool','b@x',99)],settings:{providerInstances:{pool:{environment:[{name:'QUOTA_BURN_ACCOUNTS',value:'codex=/h/.codex,second=/h/.codex-second'}]}}}});
  t3.accounts=accounts;assert.equal(accounts.length,2);
  assert.deepEqual(accounts.map(a=>[a.session.usedPercent,a.instances.map(i=>i.id)]),[[10,['codex','pool']],[20,['second','pool']]]);
  assert.ok(!JSON.stringify(t3.publicAccounts()).includes('/h/'));
  assert.equal(sharedProfiles('codex=/a'),null);assert.equal(sharedProfiles(undefined),null);
  const rows=goalProfiles(accounts),pool=rows.at(-1);
  assert.deepEqual(rows.map(r=>r.key),[...accounts.map(a=>a.id),'pool']);assert.equal(primaryInstance(accounts[1]).id,'second');
  assert.deepEqual(toggleProfile(accounts,['codex','second'],pool,true),['pool']);
  assert.deepEqual(toggleProfile(accounts,['pool'],rows[1],true),['second']);assert.deepEqual(toggleProfile(accounts,['pool'],pool,false),[]);
});

// A stand-in for Codex: it keeps the sign-in in memory until it lists its apps.
const fakeCodex=`
const fs=require('fs'),path=require('path');const read=()=>JSON.parse(fs.readFileSync(path.join(process.env.CODEX_HOME,'auth.json'),'utf8')).tokens;let t=read();
const email=()=>JSON.parse(Buffer.from(t.id_token.split('.')[1],'base64url')).email;let b='',busy=0;
process.stdin.setEncoding('utf8');process.stdin.on('data',c=>{b+=c;let i;while((i=b.indexOf('\\n'))>=0){const m=JSON.parse(b.slice(0,i));b=b.slice(i+1);if(m.id===undefined)continue;
if(m.method==='app/list'){busy=Date.now()+250;if(!fs.existsSync(path.join(process.env.CODEX_HOME,'stuck')))t=read();setTimeout(()=>out({id:m.id,error:{code:1,message:'no apps'}}),300);continue;}
if(m.method==='account/read'&&Date.now()<busy){out({id:m.id,error:{code:2,message:'unavailable'}});continue;}
out({id:m.id,result:m.method==='account/read'?{account:{type:'chatgpt',email:email()}}:{method:m.method,text:m.params&&m.params.text,token:t.access_token}});}});
process.stdin.on('end',()=>process.exit(0));const out=m=>process.stdout.write(JSON.stringify(m)+'\\n');`;
const jwt=claims=>'e30.'+Buffer.from(JSON.stringify(claims)).toString('base64url')+'.s';
const login=(home,name,version=1)=>writeFile(join(home,'auth.json'),JSON.stringify({auth_mode:'chatgpt',tokens:{id_token:jwt({email:name+'@x'}),access_token:`${name}-${version}`,refresh_token:'refresh-'+name,account_id:name}}));
async function relayFixture(){
  const root=await mkdtemp(join(tmpdir(),'quota-burn-relay-')),homes={a:join(root,'a'),b:join(root,'b')},home=join(root,'pool');
  for(const [name,path] of Object.entries(homes)){await mkdir(path);await login(path,name);}
  const relay=new Relay({accounts:parseAccounts(`a=${homes.a},b=${homes.b}`),home,dir:join(root,'relay')});await relay.prepare();await relay.listen();
  const child=spawn(process.execPath,['-e',fakeCodex],{env:{...process.env,CODEX_HOME:home},stdio:['pipe','pipe','inherit']}),input=new PassThrough(),output=new PassThrough();relay.attach(child,input,output);
  let text='';const received=[];output.setEncoding('utf8');output.on('data',c=>{text+=c;let i;while((i=text.indexOf('\n'))>=0){received.push(JSON.parse(text.slice(0,i)));text=text.slice(i+1);}});
  const send=m=>input.write(JSON.stringify(m)+'\n');
  const call=async(id,method,params)=>{send({id,method,params});for(;;){const m=received.find(m=>m.id===id);if(m)return m;await new Promise(r=>setTimeout(r,5));}};
  return {root,homes,home,relay,input,received,send,call,async close(){input.end();await new Promise(r=>child.on('close',r));await relay.close();await rm(root,{recursive:true,force:true});}};
}

test('the relay changes the account of a running Codex and stays invisible to T3',async()=>{
  const f=await relayFixture();try{
    await assert.rejects(f.relay.use('b'),/starting/);assert.equal(f.relay.active,'a');
    await f.call(1,'initialize');f.send({method:'initialized'});
    assert.equal((await f.call(2,'turn/start',{text:'é'.repeat(200000)})).result.text.length,200000);
    assert.deepEqual(await askRelay(f.relay.address),{account:'a'});
    assert.deepEqual(await askRelay(f.relay.address,{use:'b'}),{account:'b'});
    assert.equal((await f.call(3,'turn/start')).result.token,'b-1');
    const copy=await readFile(join(f.home,'auth.json'),'utf8');assert.ok(!copy.includes('refresh-b'));
    if(process.platform!=='win32')assert.equal((await stat(join(f.home,'auth.json'))).mode&0o777,0o600);
    assert.match(await readFile(join(f.homes.a,'auth.json'),'utf8'),/refresh-a/);
    // Codex renewed the sign-in in the account's own home.
    await login(f.homes.b,'b',2);await f.relay.sync();assert.equal((await f.call(4,'turn/start')).result.token,'b-2');
    // Signing out here would only touch the copy.
    assert.match((await f.call(5,'account/logout')).error.message,/share this profile/);
    assert.match((await askRelay(f.relay.address,{use:'c'})).error,/Unknown/);
    await new Promise(r=>setTimeout(r,350));
    assert.deepEqual(f.received.map(m=>m.id),[1,2,3,4,5]);
    // Another Codex process of this profile starts on the same account and leaves the copy alone.
    const before=(await stat(join(f.home,'auth.json'))).mtimeMs,next=new Relay({accounts:f.relay.accounts,home:f.home,dir:f.relay.dir});
    await next.prepare();assert.equal(next.active,'b');assert.equal((await stat(join(f.home,'auth.json'))).mtimeMs,before);
    // Two workspaces of one person have the same address.
    await writeFile(join(f.homes.a,'auth.json'),JSON.stringify({tokens:{id_token:jwt({email:'b@x'}),access_token:'a-3',refresh_token:'r',account_id:'a'}}));
    assert.deepEqual(await askRelay(f.relay.address,{use:'a'}),{account:'a'});assert.equal((await f.call(6,'turn/start')).result.token,'a-3');
  }finally{await f.close();}
});

test('the relay reports the quota of the account in use, not a late one of the previous account',async()=>{
  const f=await relayFixture();try{
    await f.call(1,'initialize');f.send({method:'initialized'});await f.call(2,'x');
    const report=(used,resetsAt,limitId='codex')=>f.relay.observe({limitId,primary:{usedPercent:used,windowDurationMins:300,resetsAt},secondary:{usedPercent:1,windowDurationMins:10080,resetsAt:resetsAt+9000}});
    report(97,1000);report(10,1000,'other-model');const a=await askRelay(f.relay.address);assert.equal(a.limits.account,'a');assert.equal(a.limits.primary.usedPercent,97);
    assert.deepEqual(await askRelay(f.relay.address,{use:'b'}),{account:'b'});
    report(98,1001);assert.equal((await askRelay(f.relay.address)).limits,undefined);
    report(3,1010);assert.deepEqual([(await askRelay(f.relay.address)).limits.account,f.relay.limits.primary.usedPercent],['b',3]);
  }finally{await f.close();}
});

test('Codex runs in its own process group and stops with the relay',{skip:process.platform==='win32'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'quota-burn-relay-')),homes={a:join(root,'a'),b:join(root,'b')},file=join(root,'relay.mjs'),codex=join(root,'codex');
  try{
    for(const [name,path] of Object.entries(homes)){await mkdir(path);await login(path,name);}
    await copyFile(new URL('../hooks/relay.mjs',import.meta.url),file);await writeFile(codex,'#!/usr/bin/env node\n'+fakeCodex,{mode:0o755});
    const env={...process.env,CODEX_HOME:join(root,'pool'),QUOTA_BURN_CODEX:codex,QUOTA_BURN_ACCOUNTS:`a=${homes.a},b=${homes.b}`};
    const groupOf=async pid=>(await readFile(`/proc/${pid}/stat`,'utf8')).split(') ')[1].split(' ')[2],alive=pid=>{try{process.kill(pid,0);return true;}catch{return false;}};
    for(const stop of ['SIGTERM','SIGKILL']){
      const relay=spawn(process.execPath,[file,'app-server'],{env,stdio:['pipe','pipe','inherit'],detached:true}),closed=new Promise(r=>relay.on('close',r));
      relay.stdin.write('{"id":1,"method":"initialize"}\n');await new Promise(r=>relay.stdout.once('data',r));
      const child=+(await readFile(`/proc/${relay.pid}/task/${relay.pid}/children`,'utf8')).trim();
      assert.equal(await groupOf(relay.pid),String(relay.pid));assert.equal(await groupOf(child),String(child));
      process.kill(-relay.pid,stop);await closed;for(let i=0;alive(child)&&i<100;i++)await new Promise(r=>setTimeout(r,20));
      assert.equal(alive(child),false,stop);
    }
  }finally{await rm(root,{recursive:true,force:true});}
});

test('the relay keeps the previous account when a change fails',async()=>{
  const f=await relayFixture();try{
    await f.call(1,'initialize');f.send({method:'initialized'});await f.call(2,'x');
    await rm(join(f.homes.b,'auth.json'));assert.match((await askRelay(f.relay.address,{use:'b'})).error,/Sign in/);
    await login(f.homes.b,'b');await writeFile(join(f.home,'stuck'),'');f.relay.grace=200;
    const answer=await askRelay(f.relay.address,{use:'b'});assert.equal(answer.account,'a');assert.match(answer.error,/previous account/);
    assert.match(await readFile(join(f.home,'auth.json'),'utf8'),/a-1/);assert.match(await readFile(f.relay.state,'utf8'),/"a"/);assert.equal((await f.call(3,'x')).result.token,'a-1');
  }finally{await f.close();}
  assert.throws(()=>parseAccounts('a=/x'),/two/);assert.throws(()=>parseAccounts('a=/x,a=/y'),/two/);assert.throws(()=>parseAccounts('a,b'),/profile=/);
  assert.throws(()=>new Relay({accounts:parseAccounts('a=/x,b=/y'),home:resolve('/x'),dir:'/z'}),/own Codex home/);
});

test('the hook changes account at once, and reports a refused change',async()=>{
  const config={url:'http://burn:4317',token:'t'},sent=[];let active='a',sleeps=0;
  const run=(answers,change)=>{sent.length=0;sleeps=0;return runHook('codex',{session_id:'s',prompt:'private'},config,{relay:'/relay',sleep:async()=>{sleeps++;},
    ask:async(_,m={})=>m.use?change(m.use):{account:active},fetcher:async(_,o)=>{sent.push(JSON.parse(o.body));return{ok:true,json:async()=>answers.shift()};}});};
  assert.equal(await run([{hold:true,account:'b'},{hold:false}],id=>({account:active=id})),'resumed');
  assert.equal(sleeps,0);assert.deepEqual(sent.map(s=>s.account),['a','b']);assert.ok(!JSON.stringify(sent).includes('private'));
  assert.equal(await run([{hold:true,account:'a'},{hold:true,until:null},{hold:false}],()=>({account:'b',error:'no'})),'resumed');
  assert.deepEqual(sent.map(s=>s.failed),[undefined,'a',undefined]);assert.equal(sleeps,2);
  assert.equal(await run([{hold:false}],()=>{throw Error();}),'allowed');
});

// The user picks the account of a shared profile.
test('a chosen account is used at the next step, once, and the limits then decide again',async()=>{
  const f=pair();try{
    const ask=await mine(f),pool=()=>f.engine.snapshot().profiles.pool;assert.deepEqual(await ask('i'),{hold:false});
    f.engine.setProfile('pool',{use:'b'});assert.deepEqual([pool().using,pool().next],['a','b']);
    f.engine.setProfile('pool',{stay:false});assert.deepEqual([pool().stay,pool().next],[false,'b']);
    assert.deepEqual(await ask('i'),{hold:true,until:null,account:'j'});assert.deepEqual(await ask('j'),{hold:false});
    assert.deepEqual([pool().using,pool().next,pool().stay],['b',null,false]);assert.match(f.store.events()[0].message,/Account changed to B: Mine/);
    f.b.session.usedPercent=98;assert.equal((await ask('j')).account,'i');assert.deepEqual(await ask('i'),{hold:false});
    // Without a running conversation, the choice waits and can be cancelled.
    f.b.session.usedPercent=0;f.engine.setProfile('pool',{use:'b'});f.engine.setProfile('pool',{use:null});assert.equal(pool().next,null);assert.deepEqual(await ask('i'),{hold:false});
  }finally{f.close();}
});
test('every running conversation follows the chosen account, and a held one leaves at once',async()=>{
  const f=pair();try{
    const ask=await mine(f);await f.t3.dispatch({type:'thread.create',threadId:'two',projectId:'repo',modelSelection:{instanceId:'pool'}});
    f.t3.shell.threads.push({id:'two',title:'Two',projectId:'repo',modelSelection:{instanceId:'pool'},session:{status:'running'}});
    const two=account=>f.engine.gate.decide({provider:'codex',session:'session-two',id:'h2',account});
    f.engine.setProfile('pool',{use:'b'});assert.equal((await ask('i')).account,'j');assert.deepEqual(await ask('j'),{hold:false});
    assert.equal(f.engine.snapshot().profiles.pool.next,'b');assert.equal((await two('i')).account,'j');assert.deepEqual(await two('j'),{hold:false});
    assert.equal(f.engine.snapshot().profiles.pool.next,null);
    f.t3.shell.threads.pop();f.b.session.usedPercent=98;f.b.session.resetsAt=later(.05);assert.deepEqual(await ask('j'),{hold:true,until:f.b.session.resetsAt});
    f.engine.setProfile('pool',{use:'a'});assert.equal((await ask('j')).account,'i');
  }finally{f.close();}
});
test('an account at its limit, paused or signed out cannot be chosen; a later limit drops the choice',async()=>{
  const f=pair();try{
    const ask=await mine(f);assert.throws(()=>f.engine.setProfile('pool',{use:'x'}),/Unknown/);assert.throws(()=>f.engine.setProfile('pool',{}),/Unknown/);
    f.b.session.usedPercent=98;assert.throws(()=>f.engine.setProfile('pool',{use:'b'}),/limit/);f.b.session.usedPercent=0;
    f.b.authStatus='unauthenticated';assert.throws(()=>f.engine.setProfile('pool',{use:'b'}),/Sign in/);f.b.authStatus='authenticated';
    f.engine.setPolicy('b',{paused:true});assert.throws(()=>f.engine.setProfile('pool',{use:'b'}),/paused/);f.engine.setPolicy('b',{paused:false});
    f.engine.setProfile('pool',{use:'b'});f.b.weekly.usedPercent=100;assert.deepEqual(await ask('i'),{hold:false});assert.equal(f.engine.snapshot().profiles.pool.next,null);
    assert.equal(f.store.events().filter(e=>e.level==='error').length,1);
  }finally{f.close();}
});
test('a goal follows the chosen account in the same turn',async()=>{
  const f=await started();try{
    f.engine.setProfile('pool',{use:'b'});await f.engine.pollRuns();assert.equal(f.engine.runs()[0].accountId,'b');
    assert.equal((await f.ask('i')).account,'j');assert.deepEqual(await f.ask('j'),{hold:false});await f.engine.pollRuns();
    assert.equal(f.engine.runs()[0].accountId,'b');assert.equal(f.engine.snapshot().profiles.pool.next,null);assert.equal(f.stops(),0);assert.equal(f.sent(),1);
  }finally{f.close();}
});

test('the overview places conversations on the account in use and estimates when its quota ends',()=>{
  const state={profiles:{pool:{using:'b'}},accounts:[{id:'a',instances:[{id:'i'},{id:'pool'}]},{id:'b',instances:[{id:'j'},{id:'pool'}]}]};
  assert.deepEqual(['i','pool','other'].map(id=>threadAccount(state,id)),['a','b',null]);
  const m=60000,now=1000*m,reset=now+200*m,falling=[[now-60*m,100],[now-40*m,80],[now-20*m,60],[now,40]];
  // One point per minute: 37 points above the limit last 37 minutes.
  const pace=recentPace(falling,now);assert.equal(pace*m,1);
  assert.deepEqual(project(falling,now,reset,pace,3),[[now,40],[now+37*m,3],[reset,3],[reset,100]]);
  assert.deepEqual(project(falling,now,now+10*m,pace,3),[[now,40],[now+10*m,30],[now+10*m,100]]);
  // Nothing runs, or the quota just came back: the level stays the same.
  assert.equal(project(falling,now,reset,0,3)[1][1],40);assert.equal(recentPace([[now-20*m,5],[now-5*m,100],[now,98]],now),0);
  assert.deepEqual(project(falling,now,NaN,pace,3),[]);assert.deepEqual(project([],now,reset,recentPace([],now),3),[]);
});
test('the weekly estimate uses the last two days, resets included',()=>{
  const h=3600000,now=1000*h,points=[[now-60*h,90],[now-48*h,60],[now-24*h,36],[now-20*h,100],[now,76]];
  const pace=weeklyPace(points,now),end=project(points,now,now+100*h,pace,1)[1];assert.equal(Math.round(pace*h*1e6),1e6);assert.deepEqual(end.map(Math.round),[now+75*h,1]);
  // Too few readings say nothing.
  assert.equal(weeklyPace(points.slice(-1),now),0);assert.equal(weeklyPace([],now),0);
});
test('the quota history covers one day with one reading every ten minutes, and ten days by hour',()=>{
  const f=pair();try{
    const at=h=>new Date(Date.UTC(2030,0,1)+h*3600000).toISOString(),real=Date.now;Date.now=()=>Date.parse(at(48));
    try{for(const h of [1,30,30.02,30.1,30.2,47])f.store.sample({id:'a',checkedAt:at(h),session:{usedPercent:h},weekly:{usedPercent:1}});f.store.sample({id:'a',checkedAt:at(47.5),weekly:{usedPercent:9}});
      assert.deepEqual(f.store.history('a').map(h=>h.used),[30.1,30.2,47,9]);
      for(const [h,weekly] of [[-193,5],[-191,20],[-190.9,21],[-190.5,null]])f.store.sample({id:'a',checkedAt:at(h),session:{usedPercent:1},weekly:weekly===null?null:{usedPercent:weekly}});
      assert.deepEqual(f.store.weekHistory('a').map(h=>h.used),[21,1,1,9]);
    }finally{Date.now=real;}
  }finally{f.close();}
});
