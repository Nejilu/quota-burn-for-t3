import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fixture} from './support.mjs';
import {conversationLimit,Gate} from '../server/gate.mjs';
import {HOLD_GRACE_MS,HOLD_TOOL_GRACE_MS} from '../server/native-engine.mjs';
import {T3Adapter} from '../server/t3.mjs';
import {plan} from '../server/planner.mjs';
import {afterReset} from '../server/providers.mjs';
import {defaultPolicy} from '../server/schema.mjs';
import {t3Binary,bundledBinary} from '../server/platform.mjs';
import {runHook} from '../hooks/hook.mjs';
import {install,eventHook,antigravityHook,antigravityProfiles} from '../hooks/install.mjs';

const providerOf={codex:'codex',claudeAgent:'claude',antigravity:'antigravity'};
const ask=(f,driver,id='hook-1')=>f.engine.gate.decide({provider:providerOf[driver],session:'session-'+f.engine.runs()[0].threadId,id});
const interrupts=f=>f.commands.filter(c=>c.type==='run.interrupt').length;
const messages=f=>f.commands.filter(c=>c.type==='message.dispatch');

for(const driver of ['codex','claudeAgent','antigravity'])test(`${driver}: the session limit holds the turn in place, then it resumes without Stop or a message`,async()=>{
  const f=fixture(driver);try{
    await f.launch();await f.engine.pollRuns();
    assert.deepEqual(await ask(f,driver),{hold:false});
    f.a.session.usedPercent=98;await f.engine.pollRuns();
    assert.equal(f.engine.runs()[0].status,'running');
    assert.deepEqual(await ask(f,driver),{hold:true,until:f.a.session.resetsAt});
    await f.engine.pollRuns();assert.equal(f.engine.runs()[0].status,'held');assert.equal(f.engine.snapshot().holds[0].managed,true);
    for(let i=0;i<3;i++){await ask(f,driver);await f.engine.pollRuns();}
    f.a.session.usedPercent=0;await f.engine.pollRuns();
    assert.deepEqual(await ask(f,driver),{hold:false});await f.engine.pollRuns();
    assert.equal(f.engine.runs()[0].status,'running');assert.equal(f.engine.snapshot().holds.length,0);
    assert.equal(interrupts(f),0);assert.equal(messages(f).length,1);
  }finally{f.close();}
});

test('without an active hook the session limit still uses Stop',async()=>{
  const f=fixture();try{await f.launch();f.a.session.usedPercent=98;await f.engine.pollRuns();assert.equal(interrupts(f),1);}finally{f.close();}
});

test('a hook that stops answering falls back to Stop after a grace period, later while a tool runs',async()=>{
  const f=fixture();try{
    await f.launch();await f.engine.pollRuns();await ask(f,'codex');f.a.session.usedPercent=98;await f.engine.pollRuns();
    const age=ms=>{const r=f.engine.runs()[0];f.store.put('runs',{...r,hold:{...r.hold,since:new Date(Date.now()-ms).toISOString()}});};
    f.detail.turnItems.push({id:'tool',runId:f.detail.runs[0].id,type:'command_execution',status:'running'});
    age(HOLD_GRACE_MS+1000);await f.engine.pollRuns();assert.equal(interrupts(f),0);
    f.detail.turnItems[0].status='completed';await f.engine.pollRuns();assert.equal(interrupts(f),1);
    assert.ok(HOLD_TOOL_GRACE_MS>HOLD_GRACE_MS);
    assert.equal((await ask(f,'codex')).hold,true,'no extra model step while T3 processes Stop');
  }finally{f.close();}
});

test('the weekly reserve, a pause and a human message end the hold instead of prolonging it',async()=>{
  for(const act of [f=>{f.a.weekly.usedPercent=99;},f=>f.engine.projectAction('p','pause')]){const f=fixture();try{
    await f.launch();await f.engine.pollRuns();await ask(f,'codex');f.a.session.usedPercent=98;await f.engine.pollRuns();await ask(f,'codex');await f.engine.pollRuns();
    await act(f);await f.engine.pollRuns();assert.equal(interrupts(f),1);await f.engine.pollRuns();
    assert.equal(f.engine.runs()[0].status,'interrupted');assert.equal((await ask(f,'codex')).hold,false);
  }finally{f.close();}}
  const f=fixture();try{
    await f.launch();await f.engine.pollRuns();await ask(f,'codex');f.a.session.usedPercent=98;await f.engine.pollRuns();await ask(f,'codex');
    f.detail.messages.push({id:'human',role:'user',createdBy:'user',createdAt:new Date(Date.now()+10).toISOString()});await f.engine.pollRuns();
    assert.equal(f.engine.runs()[0].status,'handed-off');assert.equal((await ask(f,'codex')).hold,false);assert.equal(interrupts(f),0);
  }finally{f.close();}
});

test('time on hold does not count toward the duration limit',async()=>{
  const f=fixture();try{
    await f.launch();await f.engine.pollRuns();await ask(f,'codex');f.a.session.usedPercent=98;await f.engine.pollRuns();await ask(f,'codex');await f.engine.pollRuns();
    f.detail.providerTurns[0].startedAt=new Date(Date.now()-3*3600000).toISOString();
    f.store.put('runs',{...f.engine.runs()[0],heldSince:new Date(Date.now()-2.9*3600000).toISOString()});
    await f.engine.pollRuns();assert.equal(interrupts(f),0);
    f.a.session.usedPercent=0;await f.engine.pollRuns();assert.equal(interrupts(f),0);assert.ok(f.engine.runs()[0].heldMs>2.8*3600000);
  }finally{f.close();}
});

test('stale quotas hold the turn until a fresh reading',async()=>{
  const f=fixture();try{
    await f.launch();await f.engine.pollRuns();await ask(f,'codex');f.a.checkedAt=new Date(Date.now()-360000).toISOString();await f.engine.pollRuns();
    assert.deepEqual(await ask(f,'codex'),{hold:true,until:null});await f.engine.pollRuns();assert.equal(f.engine.runs()[0].status,'held');
    f.a.checkedAt=new Date().toISOString();await f.engine.pollRuns();assert.equal((await ask(f,'codex')).hold,false);assert.equal(interrupts(f),0);
  }finally{f.close();}
});

test('a session that ended releases the turn while the provider repeats its old reading',async()=>{
  const f=fixture('claudeAgent'),reset=ms=>{f.a.session.resetsAt=new Date(Date.now()-ms).toISOString();f.a.checkedAt=new Date().toISOString();};try{
    await f.launch();await f.engine.pollRuns();await ask(f,'claudeAgent');f.a.session.usedPercent=98;await f.engine.pollRuns();
    assert.equal((await ask(f,'claudeAgent')).hold,true);
    reset(30000);await f.engine.pollRuns();assert.equal((await ask(f,'claudeAgent')).hold,true);
    reset(3700000);await f.engine.pollRuns();assert.equal((await ask(f,'claudeAgent')).hold,true);
    reset(90000);await f.engine.pollRuns();assert.equal((await ask(f,'claudeAgent')).hold,false);
    await f.engine.pollRuns();assert.equal(f.engine.runs()[0].status,'running');assert.equal(f.engine.snapshot().accounts[0].session.usedPercent,0);
    assert.equal(interrupts(f),0);assert.equal(messages(f).length,1);assert.equal(f.a.session.usedPercent,98);
  }finally{f.close();}
});

test('a goal can start after a session reset, but never on an ended week',()=>{
  const now=Date.now(),at=ms=>new Date(now+ms).toISOString(),campaign={id:'c',mode:'immediate',enabled:true,status:'ready',accountIds:['a']};
  const a={id:'a',driver:'claudeAgent',authStatus:'authenticated',checkedAt:at(0),session:{usedPercent:100,resetsAt:at(-90000),windowDurationMins:300},weekly:{usedPercent:5,resetsAt:at(86400000)}};
  assert.equal(plan(a,defaultPolicy(),campaign,now).code,'stale');assert.equal(plan(afterReset(a,now),defaultPolicy(),campaign,now).shouldRun,true);
  assert.equal(plan(afterReset({...a,weekly:{usedPercent:5,resetsAt:at(-90000)}},now),defaultPolicy(),campaign,now).code,'stale');
  for(const session of [null,undefined,{usedPercent:0,resetsAt:null},{usedPercent:50,resetsAt:'invalid'}])assert.equal(afterReset({session},now).session,session);
});

test('Antigravity resumes with a short message after Stop and completes when T3 removes its goal',async()=>{
  const f=fixture('antigravity');try{
    await f.launch();assert.equal(messages(f)[0].text,'/goal Complete the useful work');
    await f.engine.projectAction('p','pause');await f.engine.pollRuns();assert.equal(f.store.get('projects','p').state,'paused');
    await f.engine.projectAction('p','resume');await f.launch();assert.equal(messages(f).at(-1).text,'Continue.');
    await f.engine.pollRuns();assert.equal(f.engine.runs()[0].status,'running');
    f.detail.runs.at(-1).status='completed';await f.engine.pollRuns();assert.equal(f.store.get('projects','p').state,'completed');
    await f.engine.projectAction('p','resume');await f.launch();assert.equal(messages(f).at(-1).text,'/goal Complete the useful work');
  }finally{f.close();}
});

test('an Antigravity refusal blocks the goal and is never retried automatically',async()=>{
  const f=fixture('antigravity');try{await f.launch();f.detail.runs[0].status='failed';f.detail.providerThreads[0].goal=null;await f.engine.pollRuns();
    assert.equal(f.store.get('projects','p').state,'blocked');await f.engine.tick();assert.equal(messages(f).length,1);
  }finally{f.close();}
});

function manual(f,{instance='i',busy=true}={}){
  f.threads.set('mine',{thread:{id:'mine',projectId:'repo',modelSelection:{instanceId:instance},activeProviderThreadId:'pt'},runs:[{id:'r',ordinal:1,status:busy?'running':'completed'}],messages:[],nodes:[],providerThreads:[{id:'pt',goal:null,nativeThreadRef:{nativeId:'my-session'}}],providerTurns:[],runtimeRequests:[]});
  f.t3.shell.threads=[{id:'mine',title:'My work',projectId:'repo',modelSelection:{instanceId:instance},session:{status:busy?'running':'ready'}}];
}
const mine=(f,session='my-session',id='h')=>f.engine.gate.decide({provider:'codex',session,id});

test('personal conversations are held only when the account option is on, and can be released',async()=>{
  const f=fixture();try{
    manual(f);f.a.session.usedPercent=98;
    assert.equal((await mine(f)).hold,false);
    f.engine.setPolicy('a',{holdConversations:true});
    assert.equal((await mine(f)).hold,true);assert.equal(f.engine.snapshot().holds[0].title,'My work');
    f.engine.gate.release('mine');assert.equal((await mine(f)).hold,false);
    assert.throws(()=>f.engine.gate.release('mine'),/no longer on hold/);
  }finally{f.close();}
});

test('a manual pause waits whatever the quota, survives a restart and ends with Resume',async()=>{
  const f=fixture();try{
    manual(f);assert.equal((await mine(f)).hold,false);
    f.engine.gate.pause('mine');assert.equal(f.engine.snapshot().pauses[0].id,'mine');assert.equal(f.engine.snapshot().holds.length,0);
    assert.deepEqual(await mine(f),{hold:true,until:null});
    const [row]=f.engine.snapshot().holds;assert.equal(row.pause,'manual');assert.equal(row.managed,false);assert.equal(row.instanceId,'i');assert.equal(row.accountId,'a');
    f.engine.gate=new Gate(f.engine);assert.equal((await mine(f)).hold,true);
    assert.throws(()=>f.engine.gate.autoResume('mine',true),/paused manually/);
    f.engine.gate.release('mine');assert.equal(f.engine.snapshot().holds.length,0);assert.equal((await mine(f)).hold,false);
    assert.equal(f.store.list('pauses').length,0);assert.equal(interrupts(f),0);assert.equal(messages(f).length,0);
  }finally{f.close();}
});

test('Resume after a manual pause also passes a limit in progress, and never revives a pause on a stale reading',async()=>{
  const f=fixture();try{
    manual(f);f.engine.setPolicy('a',{holdConversations:true});f.a.session.usedPercent=98;
    f.engine.gate.pause('mine');assert.deepEqual(await mine(f),{hold:true,until:f.a.session.resetsAt});
    f.engine.gate.release('mine');assert.equal((await mine(f)).hold,false);
    f.a.session.usedPercent=10;f.engine.gate.skipped.clear();f.engine.gate.pause('mine');await mine(f);
    f.a.checkedAt=new Date(Date.now()-3600000).toISOString();f.engine.gate.release('mine');assert.equal((await mine(f)).hold,false);
  }finally{f.close();}
});

test('without automatic resume a held conversation also waits after the reset',async()=>{
  const f=fixture();try{
    manual(f);f.engine.setPolicy('a',{holdConversations:true});
    assert.throws(()=>f.engine.gate.autoResume('mine',false),/no longer on hold/);
    f.a.session.usedPercent=98;await mine(f);f.engine.gate.autoResume('mine',false);
    assert.equal((await mine(f)).until,f.a.session.resetsAt);assert.equal(f.engine.snapshot().holds[0].reason,'Session limit reached.');
    f.a.session.usedPercent=0;assert.deepEqual(await mine(f),{hold:true,until:null});assert.equal(f.engine.snapshot().holds[0].pause,'keep');
    f.engine.gate.autoResume('mine',true);assert.equal((await mine(f)).hold,false);
  }finally{f.close();}
});

test('a pause ends with its turn, and only running conversations of the user can be paused',async()=>{
  const f=fixture();try{
    manual(f,{busy:false});assert.throws(()=>f.engine.gate.pause('mine'),/not running/);assert.throws(()=>f.engine.gate.pause('missing'),/not running/);
    manual(f,{instance:'other'});assert.throws(()=>f.engine.gate.pause('mine'),/cannot be paused/);
    manual(f);f.engine.gate.pause('mine');await f.engine.tick();assert.equal(f.store.list('pauses').length,1);
    assert.equal((await mine(f,'limitping-session')).hold,false);
    f.t3.shell.threads[0].session.status='ready';await f.engine.tick();assert.equal(f.store.list('pauses').length,0);
    manual(f);assert.equal((await mine(f)).hold,false);
  }finally{f.close();}
  const g=fixture();try{
    await g.launch();const id=g.engine.runs()[0].threadId;g.t3.shell.threads=[{id,title:'Goal',modelSelection:{instanceId:'i'},session:{status:'running'}}];
    assert.throws(()=>g.engine.gate.pause(id),/goal instead/);
  }finally{g.close();}
});

test('quota pings, terminals and idle conversations are never held',async()=>{
  const f=fixture();try{
    f.engine.setPolicy('a',{holdConversations:true});f.a.session.usedPercent=100;manual(f);
    assert.equal((await mine(f,'limitping-session')).hold,false);
    manual(f,{busy:false});assert.equal((await mine(f)).hold,false);
    for(const bad of [{},{provider:'other',session:'x',id:'y'},{provider:'codex',session:'../x',id:'y'},{provider:'codex',session:{},id:'y'}])assert.equal((await f.engine.gate.decide(bad)).hold,false);
  }finally{f.close();}
});

test('personal holds need a known limit and end after an unread reset',()=>{
  const now=Date.now(),at=ms=>new Date(now+ms).toISOString(),policy={sessionReserve:3,weeklyReserve:1};
  const a=(session,weekly=50,extra={})=>({checkedAt:at(0),session:{usedPercent:session,resetsAt:at(3600000)},weekly:{usedPercent:weekly,resetsAt:at(86400000)},...extra});
  assert.equal(conversationLimit(a(96),policy,now),null);assert.equal(conversationLimit(a(97),policy,now).until,at(3600000));
  assert.equal(conversationLimit(a(97,99),policy,now).kind,'weekly');
  assert.equal(conversationLimit(a(100,50,{checkedAt:at(-400000)}),policy,now),null);
  const held={reason:'x',until:at(-60000)};
  assert.equal(conversationLimit(a(100,50,{unavailable:'x'}),policy,now,held),held);
  assert.equal(conversationLimit(a(100,50,{unavailable:'x'}),policy,now,{...held,until:at(-700000)}),null);
  assert.equal(conversationLimit({...a(100),session:{usedPercent:100,resetsAt:at(-1000)}},policy,now,held),held);
  assert.equal(conversationLimit({...a(50),weekly:{usedPercent:100,resetsAt:at(-1000)}},policy,now,held),held);
  assert.equal(conversationLimit({...a(50),weekly:{usedPercent:100,resetsAt:at(-700000)}},policy,now,held),null);
});

test('unopened windows and weekly-only plans can start work',()=>{
  const now=Date.now(),iso=ms=>new Date(ms).toISOString(),campaign={id:'c',mode:'immediate',enabled:true,status:'ready',accountIds:['a']};
  const a={id:'a',driver:'antigravity',authStatus:'authenticated',checkedAt:iso(now),session:{usedPercent:0},weekly:{usedPercent:40,resetsAt:iso(now+86400000)}};
  const first=plan(a,defaultPolicy(),campaign,now);assert.equal(first.code,'run');assert.ok(first.capacity>0);
  assert.equal(plan({...a,session:{usedPercent:5}},defaultPolicy(),campaign,now).code,'stale');
  assert.equal(plan({...a,session:null},defaultPolicy(),campaign,now).code,'run');
  assert.equal(plan({...a,weekly:null},defaultPolicy(),campaign,now).code,'unknown');
  assert.equal(plan({...a,weekly:{usedPercent:0}},defaultPolicy(),null,now).code,'wait');
});

test('Antigravity uses Gemini limits and models only, without reading its profile',async()=>{
  const at=new Date(Date.now()+3600000).toISOString(),w=(id,kind,label,usedPercent)=>({id,kind,label,usedPercent,resetsAt:at});
  const t=new T3Adapter({tokenFile:''});const [a]=await t.normalize({settings:{providerInstances:{}},providers:[{instanceId:'antigravity',driver:'antigravity',enabled:true,installed:true,auth:{status:'authenticated',email:'user@example.com'},slashCommands:[{name:'goal'}],
    models:[{slug:'gemini-3.8-pro',name:'Gemini 3.8 Pro'},{slug:'claude-sonnet',name:'Claude Sonnet'},{slug:'gpt-oss',name:'GPT-OSS'}],
    usageLimits:{checkedAt:new Date().toISOString(),windows:[w('3p-5h','session','Claude and GPT session',100),w('3p-weekly','weekly','Claude and GPT weekly',100),w('gemini-5h','session','Session',10),w('gemini-weekly','weekly','Weekly',20)]}}]});
  assert.equal(a.providerName,'Antigravity');assert.equal(a.session.id,'gemini-5h');assert.equal(a.weekly.id,'gemini-weekly');assert.deepEqual(a.extraWindows,[]);
  assert.deepEqual(a.instances[0].models.map(m=>m.id),['gemini-3.8-pro']);assert.equal(a.capabilities.resetCredits,false);assert.equal(a.instances[0].home,null);
});

test('the hook sends identifiers only, waits while held and never blocks when Burn is unreachable',async()=>{
  const config={url:'http://burn:4317',token:'t'},sent=[];const answers=[{hold:true,until:null},null,{hold:true,until:null},{hold:false}];
  const fetcher=async(url,o)=>{sent.push([String(url),JSON.parse(o.body),o.headers.Authorization]);const a=answers.shift();if(!a)throw Error('offline');return{ok:true,json:async()=>a};};
  const input={session_id:'s1',prompt:'private text',tool_input:{command:'secret'},transcript_path:'/x'};
  assert.equal(await runHook('codex',input,config,{fetcher,sleep:async()=>{}}),'resumed');
  assert.equal(sent.length,4);assert.equal(sent[0][0],'http://burn:4317/hooks/gate');assert.equal(new Set(sent.map(s=>s[1].id)).size,1);
  assert.deepEqual(Object.keys(sent[0][1]).sort(),['id','provider','session']);assert.equal(sent[0][2],'Bearer t');
  assert.equal(await runHook('claude',{session_id:'s'},config,{fetcher:async()=>{throw Error('offline');}}),'unreachable');
  assert.equal(await runHook('antigravity',{session_id:'s'},config,{fetcher}),'skipped');
  // Waiting for a quota reading is not a hold: the agent continues if Quotaburn stops then.
  const checks=[{hold:true,until:null,checking:true},{hold:false}],asks=[];
  assert.equal(await runHook('codex',{session_id:'s'},config,{sleep:async ms=>{asks.push(ms);},fetcher:async()=>({ok:true,json:async()=>checks.shift()})}),'allowed');assert.ok(asks[0]<1000);
  let once=true;assert.equal(await runHook('codex',{session_id:'s'},config,{sleep:async()=>{},fetcher:async()=>{if(once){once=false;return{ok:true,json:async()=>({hold:true,until:null,checking:true})};}throw Error('offline');}}),'unreachable');
  let clock=0,first=true;
  assert.equal(await runHook('claude',{session_id:'s'},config,{now:()=>clock,sleep:async()=>{clock+=60000;},fetcher:async()=>{if(first){first=false;return{ok:true,json:async()=>({hold:true,until:new Date(3600000).toISOString()})};}throw Error('offline');}}),'released');
  assert.ok(clock>4000000&&clock<4400000);
});

test('the installer keeps existing settings, changes nothing twice and removes only its own hooks',async()=>{
  const root=await mkdtemp(join(tmpdir(),'quota-burn-hooks-'));try{
    const codex=join(root,'codex'),claude=join(root,'claude'),t3=join(root,'t3'),profile=join(t3,'userdata','providers','antigravity','a'.repeat(64));
    for(const d of [codex,claude,join(profile,'config')])await mkdir(d,{recursive:true});
    const mineHook={hooks:{PreToolUse:[{matcher:'Bash',hooks:[{type:'command',command:'mine.sh'}]}]},model:'x'};
    await writeFile(join(claude,'settings.json'),JSON.stringify(mineHook));await writeFile(join(profile,'config','hooks.json'),'');
    const options={dir:join(root,'burn'),url:'http://burn:4317',token:'a'.repeat(64),codex:[codex],claude:[claude],antigravity:await antigravityProfiles(t3),source:resolve('hooks')};
    assert.equal((await install({...options,check:true})).length,6);await assert.rejects(readFile(join(codex,'hooks.json')));
    assert.equal((await install(options)).length,6);assert.deepEqual(await install(options),[]);
    const saved=JSON.parse(await readFile(join(claude,'settings.json'),'utf8'));assert.equal(saved.model,'x');assert.equal(saved.hooks.PreToolUse.length,2);
    assert.deepEqual(Object.keys(JSON.parse(await readFile(join(codex,'hooks.json'),'utf8')).hooks),['PreModelRequest']);
    assert.equal(JSON.parse(await readFile(join(profile,'config','hooks.json'),'utf8'))['quota-burn'].PreToolUse[0].matcher,'*');
    await install({...options,remove:true});assert.deepEqual(JSON.parse(await readFile(join(claude,'settings.json'),'utf8')),mineHook);
    assert.deepEqual(JSON.parse(await readFile(join(profile,'config','hooks.json'),'utf8')),{});
  }finally{await rm(root,{recursive:true,force:true});}
  assert.deepEqual(eventHook({},'Stop',{command:'a'},h=>h.command==='a',{remove:true}),{});assert.deepEqual(antigravityHook({other:{}},'c',{remove:true}),{other:{}});
});

test('a downloaded T3 is found when the package no longer includes it',async()=>{
  const home=await mkdtemp(join(tmpdir(),'quota-burn-t3-'));try{
    const missing=join(home,'app');assert.equal(t3Binary(missing,{home}),bundledBinary(missing,'t3'));
    const name=process.platform==='win32'?'t3.exe':'t3';
    for(const v of ['0.1.9','0.1.18']){await mkdir(join(home,'.t3','runtime','versions',v),{recursive:true});await writeFile(join(home,'.t3','runtime','versions',v,name),'');}
    assert.equal(t3Binary(missing,{home}),join(home,'.t3','runtime','versions','0.1.18',name));
  }finally{await rm(home,{recursive:true,force:true});}
});
