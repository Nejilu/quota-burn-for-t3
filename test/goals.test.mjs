import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './support.mjs';
import {Engine} from '../server/engine.mjs';
import {mergeLimits,defaultPolicy} from '../server/schema.mjs';
import {syncGoals} from '../server/goals.mjs';
import {normalizeV2ShellThread} from '../server/t3-compat.mjs';

const PERSISTENT=[{id:'reasoningEffort',value:'persistent'}],later=h=>new Date(Date.now()+h*3600000).toISOString();
// A conversation the user runs in T3. `set` changes what T3 reports about it.
function conversation(f,id='mine',first={}){
  const raw={id,title:'Research',projectId:'repo',modelSelection:{instanceId:'i',model:'m',options:PERSISTENT},runtimeMode:'full-access',status:'running',activeRunId:'t3-1',latestRunId:'t3-1',goal:null};
  const set=patch=>{
    Object.assign(raw,patch);const i=f.t3.shell.threads.findIndex(t=>t.id===id),shell=normalizeV2ShellThread({...raw});
    i<0?f.t3.shell.threads.push(shell):f.t3.shell.threads[i]=shell;
    f.threads.get(id).providerThreads[0].goal=raw.goal;f.threads.get(id).thread.modelSelection=raw.modelSelection;
  };
  f.threads.set(id,{thread:{id,projectId:'repo',modelSelection:raw.modelSelection,activeProviderThreadId:'pt'},runs:[{id:'t3-1',ordinal:0,status:'running',userMessageId:'u1',rootNodeId:'n'}],nodes:[],providerTurns:[],runtimeRequests:[],turnItems:[],
    messages:[{id:'u0',role:'user',createdBy:'user',text:'<environment_context>private</environment_context>',createdAt:later(-2)},{id:'u1',role:'user',createdBy:'user',text:'Solve it completely',createdAt:later(-1)}],
    providerThreads:[{id:'pt',goal:null,nativeThreadRef:{nativeId:'session-'+id}}]});
  set(first);
  const end=(status,patch={})=>{f.threads.get(id).runs.at(-1).status=status;set({status,activeRunId:null,...patch});};
  return {set,end};
}
// Without the goal saved in the fixture.
function empty(){const f=fixture();f.store.remove('projects','p');f.a.instances[0].models[0].options=[{id:'reasoningEffort',type:'select',options:[{id:'persistent'},{id:'high'}]}];f.goals=()=>f.store.list('projects');f.messages=()=>f.commands.filter(c=>c.type==='message.dispatch');f.stops=()=>f.commands.filter(c=>c.type==='run.interrupt').length;return f;}

test('a persistent conversation started in T3 is listed as a goal, and follows it to the end',async()=>{
  const f=empty();try{
    const c=conversation(f);await f.engine.tick();
    const [goal]=f.engine.snapshot().projects;assert.equal(f.goals().length,1);
    assert.deepEqual([goal.name,goal.goal,goal.origin,goal.kind,goal.when,goal.state,goal.runtimeMode],['Research','Solve it completely','t3','persistent','now','paused','full-access']);
    assert.equal(goal.live.status,'running');assert.equal(f.engine.snapshot().t3Threads[0].goal,'Research');
    c.set({title:'Research, renamed'});await f.engine.tick();assert.equal(f.goals().length,1);assert.equal(f.goals()[0].name,'Research, renamed');
    c.end('completed');await f.engine.tick();assert.equal(f.goals()[0].state,'completed');assert.equal(f.engine.snapshot().projects[0].live,null);
    // The user sends another message there.
    f.threads.get('mine').messages.push({id:'u2',role:'user',createdBy:'user',text:'Now check the proof',createdAt:later(0)});
    c.set({status:'running',activeRunId:'t3-2',latestRunId:'t3-2'});await f.engine.tick();
    assert.equal(f.goals()[0].state,'paused');assert.equal(f.goals()[0].goal,'Now check the proof');
    assert.equal(f.commands.length,0);
  }finally{f.close();}
});

test('a native goal from T3 is listed in any state; ordinary, agent and archived conversations are not',async()=>{
  const f=empty();try{
    const high={instanceId:'i',model:'m',options:[{id:'reasoningEffort',value:'high'}]};
    const c=conversation(f,'goal',{modelSelection:high,goal:{objective:'Ship it',status:'active'}});conversation(f,'paused',{modelSelection:high,status:'idle',activeRunId:null,goal:{objective:'Later',status:'paused'}});
    conversation(f,'chat',{modelSelection:high});conversation(f,'agent',{lineage:{rootThreadId:'goal'}});conversation(f,'old',{archivedAt:later(-1)});conversation(f,'finished',{status:'completed',activeRunId:null});
    await f.engine.tick();
    assert.deepEqual(f.goals().map(g=>[g.goal,g.state,g.reason]),[['Ship it','paused',null],['Later','paused','Paused in T3.']]);
    assert.equal(f.engine.snapshot().projects[0].kind,'goal');
    // Codex starts the next turn of a goal by itself: a short silence is not the end.
    c.end('completed');await f.engine.tick();assert.ok(f.goals()[0].following);await syncGoals(f.engine,Date.now()+61000);assert.equal(f.goals()[0].reason,'Idle in T3.');
    c.set({goal:{objective:'Ship it',status:'complete'}});
  }finally{f.close();}
});

test('a goal removed from the list returns with new work only; a deleted conversation disappears',async()=>{
  const f=empty();try{
    const c=conversation(f);await f.engine.tick();f.engine.deleteProject(f.goals()[0].id);await f.engine.tick();assert.equal(f.goals().length,0);
    c.set({activeRunId:'t3-2',latestRunId:'t3-2'});await f.engine.tick();assert.equal(f.goals().length,1);
    f.t3.shell.threads=[];await f.engine.tick();assert.equal(f.goals().length,0);assert.equal(f.store.list('ignoredGoals').length,0);
  }finally{f.close();}
});

test('an active T3 goal continues after the usage limit in the same conversation, and only then',async()=>{
  const f=empty();try{
    const c=conversation(f);conversation(f,'chat',{modelSelection:{instanceId:'i',model:'m',options:[]},projectId:'other'});await f.engine.tick();
    await f.engine.projectAction(f.goals()[0].id,'resume');await f.engine.tick();await f.engine.tick();
    assert.equal(f.commands.length,0,'activation never touches the turn in progress');
    f.a.session.usedPercent=98;c.end('limited',{usageLimitResetAt:f.a.session.resetsAt});await f.engine.tick();
    assert.equal(f.goals()[0].state,'ready');assert.equal(f.goals()[0].reason,'Stopped by the usage limit.');assert.equal(f.messages().length,0);
    assert.match(f.engine.snapshot().projects[0].waiting.reason,/Session limit/);
    f.a.session.usedPercent=0;await f.engine.tick();
    assert.equal(f.messages().length,1);assert.equal(f.messages()[0].threadId,'mine');assert.equal(f.messages()[0].text,'Continue.');
    const run=f.engine.runs()[0];assert.equal(run.persistent,true);assert.equal(run.native,false);
    await f.engine.tick();assert.equal(f.engine.runs()[0].status,'running','other conversations do not stop it');
    f.threads.get('mine').runs.at(-1).status='completed';await f.engine.tick();
    assert.equal(f.goals()[0].state,'completed');assert.equal(f.goals()[0].reason,'Persistent work completed.');assert.equal(f.messages().length,1);assert.equal(f.stops(),0);
  }finally{f.close();}
});

test('a T3 goal stopped by the user, failed or not active is never restarted',async()=>{
  for(const [status,patch,state,active] of [['interrupted',{latestRunStopRequested:true},'paused',true],['failed',{},'blocked',true],['limited',{},'paused',false],['completed',{},'completed',true]]){
    const f=empty();try{
      const c=conversation(f);await f.engine.tick();if(active)await f.engine.projectAction(f.goals()[0].id,'resume');
      c.end(status,patch);await f.engine.tick();await f.engine.tick();assert.equal(f.goals()[0].state,state,status);assert.equal(f.commands.length,0,status);
    }finally{f.close();}
  }
  // An interruption by T3 itself, for example its update, is not a Stop.
  const f=empty();try{const c=conversation(f);await f.engine.tick();await f.engine.projectAction(f.goals()[0].id,'resume');c.end('interrupted');await f.engine.tick();assert.equal(f.messages().length,1);}finally{f.close();}
});

test('a persistent goal created in Quotaburn is an ordinary message; the user can continue it in T3',async()=>{
  const f=empty();try{
    f.store.put('projects',{...f.p,options:PERSISTENT,when:'now'});await f.engine.tick();
    assert.equal(f.messages()[0].text,f.p.goal);assert.equal(f.commands.find(c=>c.type==='thread.create').title,'Goal');
    const threadId=f.engine.runs()[0].threadId,saved=f.detail;
    saved.messages.push({id:'human',role:'user',createdBy:'user',text:'Also check the tests',createdAt:new Date(Date.now()+20).toISOString()});
    await f.engine.pollRuns();assert.equal(f.engine.runs()[0].status,'handed-off');assert.equal(f.goals()[0].state,'ready');
    // T3 now runs the user's own turn: Quotaburn waits for its end and sends nothing.
    f.t3.shell.threads=[normalizeV2ShellThread({id:threadId,title:'Goal',projectId:'repo',modelSelection:{instanceId:'i',model:'m',options:PERSISTENT},status:'running',activeRunId:'x',latestRunId:'x'})];
    await f.engine.tick();assert.equal(f.engine.snapshot().projects[0].live.status,'running');assert.equal(f.messages().length,1);
    f.t3.shell.threads=[normalizeV2ShellThread({...f.t3.shell.threads[0],status:'completed',activeRunId:null})];await f.engine.tick();assert.equal(f.goals()[0].state,'completed');assert.equal(f.messages().length,1);
  }finally{f.close();}
});

test('the active goal waits at the limits of its account, even where other conversations do not',async()=>{
  const f=empty();try{
    conversation(f);await f.engine.tick();const ask=()=>f.engine.gate.decide({provider:'codex',session:'session-mine',id:'h'});
    f.a.session.usedPercent=98;assert.deepEqual(await ask(),{hold:false});
    await f.engine.projectAction(f.goals()[0].id,'resume');assert.deepEqual(await ask(),{hold:true,until:f.a.session.resetsAt});
    assert.equal(f.engine.snapshot().projects[0].live.status,'held');assert.equal(f.engine.snapshot().projects[0].live.hold.until,f.a.session.resetsAt);
  }finally{f.close();}
});

test('a normal Codex profile reads its quota again only where its limits apply',async()=>{
  const f=empty();try{
    conversation(f);f.store.put('projects',{...f.p,state:'paused'});await f.engine.tick();let reads=0;f.t3.reread=async()=>{reads++;f.a.session.usedPercent=97;f.a.checkedAt=new Date().toISOString();};
    const ask=()=>f.engine.gate.decide({provider:'codex',session:'session-mine',id:'h'+Math.random()});
    f.a.session.usedPercent=93;assert.deepEqual(await ask(),{hold:false});assert.equal(reads,0);
    f.engine.setPolicy('a',{holdConversations:true});assert.deepEqual(await ask(),{hold:true,until:f.a.session.resetsAt});assert.equal(reads,1);
  }finally{f.close();}
});

test('a goal reserved for campaigns waits for one; a campaign of another goal does not hold it back',async()=>{
  const f=empty();try{
    f.store.put('projects',{...f.p,when:'campaign'});await f.engine.tick();assert.equal(f.messages().length,0);assert.match(f.engine.snapshot().projects[0].waiting.reason,/campaign/);
    f.store.put('projects',{...f.p,id:'other',state:'paused'});
    f.engine.saveCampaign({name:'Other',mode:'immediate',accountIds:['a'],projectIds:['other']});await f.engine.tick();assert.equal(f.messages().length,0);
    f.engine.saveCampaign({name:'Mine',mode:'immediate',accountIds:['a'],projectIds:['p']});await f.engine.tick();assert.equal(f.messages().length,1);
  }finally{f.close();}
});

test('a goal can use a running conversation once; T3 decides the settings of its own goals',async()=>{
  const f=empty();try{
    f.t3.validateFolder=async p=>p;f.t3.remote=true;conversation(f,'chat',{modelSelection:{instanceId:'i',model:'m',options:[]}});
    const input={...f.p,existingThreadId:'chat'};const saved=await f.engine.saveProject(input);assert.equal(saved.existingThreadId,'chat');assert.equal(saved.when,'plan');
    await assert.rejects(f.engine.saveProject(input),/already used by the goal/);
    conversation(f);await f.engine.tick();const t3=f.goals().find(g=>g.origin==='t3'),edited=await f.engine.saveProject({...t3,when:'campaign',model:'unknown',goal:'Other'},t3.id);
    assert.deepEqual([edited.when,edited.model,edited.goal],['campaign','m','Solve it completely']);
  }finally{f.close();}
});

test('an account near its limit is read more often while a conversation uses it',async()=>{
  const f=empty();try{
    const reads=[];f.t3.connect=async(refresh,only)=>{reads.push(only&&[...only]);return{};};conversation(f);
    f.a.checkedAt=later(-.01);f.a.session.usedPercent=50;await f.engine.tick();assert.deepEqual(reads,[]);
    f.a.session.usedPercent=85;await f.engine.tick();await f.engine.tick();assert.deepEqual(reads,[['i']]);
  }finally{f.close();}
});

test('a container restart keeps automation as it was; a Stop by the user pauses it',async()=>{
  for(const [restarts,mode] of [[true,'active'],[false,'paused']]){const f=fixture();try{await f.launch();await f.engine.shutdown({restarts});assert.equal(f.store.settings().mode,mode);assert.equal(f.engine.runs()[0].status,'interrupting');}finally{f.close();}}
});

test('separate limits become one pair per account, without spending more on goals',()=>{
  const end=share=>[{share,when:'end',hours:0}],old={id:'a',enabled:true,paused:false,weeklyReserve:10,sessionReserve:5,holdConversations:true,holdSession:3,holdWeekly:1,weeklyParts:end(100)};
  assert.deepEqual(mergeLimits(old),{id:'a',paused:false,holdConversations:true,sessionReserve:3,weeklyReserve:1,weeklyParts:end(90)});
  assert.equal(mergeLimits({...old,sessionReserve:20}).sessionReserve,20);assert.equal(mergeLimits({...old,sessionReserve:20,holdSession:8}).sessionReserve,8);
  assert.equal(mergeLimits({...old,enabled:false}).paused,true);
  assert.deepEqual(mergeLimits({...old,weeklyReserve:30,weeklyParts:[{share:60,when:'end',hours:0},{share:40,when:'start',hours:0}]}).weeklyParts,[{share:40,when:'start',hours:0},{share:30,when:'end',hours:0}]);
  assert.equal(mergeLimits({id:'a',...defaultPolicy()}),null);
  const f=fixture();try{f.store.put('policies',old);const e=new Engine(f.store,f.t3);assert.equal(e.policy('a').weeklyReserve,1);assert.equal('holdSession' in f.store.get('policies','a'),false);}finally{f.close();}
});
test('only T3 can say that a native goal is complete',async()=>{
  const high={instanceId:'i',model:'m',options:[{id:'reasoningEffort',value:'high'}]},goal={objective:'Ship it',status:'active'};
  for(const [driver,left,state,reason] of [['codex',{...goal,status:'complete'},'completed','Completed in T3.'],['codex',null,'paused','Goal removed in T3.'],['codex',{...goal,status:'archived_later'},'paused','Stopped in T3.'],['antigravity',null,'completed','Completed in T3.']]){
    const f=empty();try{
      f.a.instances[0].driver=driver;const c=conversation(f,'mine',{modelSelection:high,goal});await f.engine.tick();
      c.end('completed',{goal:left});await f.engine.tick();assert.deepEqual([f.goals()[0].state,f.goals()[0].reason],[state,reason]);
    }finally{f.close();}
  }
});
