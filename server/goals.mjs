// Goals started in T3. Every conversation with a native /goal, or whose model works
// in persistent effort, is listed with Quotaburn's own goals and follows T3's state.
import { randomUUID } from 'node:crypto';
import { activeStatuses,isBusy } from './planner.mjs';

// A native goal can stay idle between two turns. Later, nothing continues it.
const IDLE_MS=60000,IGNORED='ignoredGoals';

// "Persistent" is an effort level: one very long turn, without a goal object in T3.
export const persistentEffort=options=>(options||[]).some(o=>/effort|reason/i.test(o.id)&&/persist/i.test(o.value));
export const goalKind=thread=>thread?.goal&&thread.goal.status!=='complete'?'goal':persistentEffort(thread?.modelSelection?.options)?'persistent':null;
export const goalThreads=goal=>[...new Set([goal?.existingThreadId,...Object.values(goal?.bindings||{})].filter(Boolean))];
export const ownerOf=(goals,threadId)=>goals.find(g=>goalThreads(g).includes(threadId))||null;
// Agents open their own conversations. They belong to the goal of the first one.
const isRoot=thread=>!thread.lineage?.rootThreadId||thread.lineage.rootThreadId===thread.id;
export const listable=thread=>!thread.archivedAt&&!thread.deletedAt&&isRoot(thread);

export function instructions(thread) {
  if(thread.goal?.objective)return thread.goal.objective.slice(0,24000);
  const own=(thread.messages||[]).filter(m=>m.role==='user'&&(!m.createdBy||m.createdBy==='user')&&!m.notification&&!m.senderThreadId&&m.text?.trim()&&!/^\s*<(environment_context|user_instructions|recommended_plugins)/.test(m.text));
  return (own.at(-1)?.text||thread.title||'Conversation').replace(/^\s*\/goal\s+/,'').slice(0,24000);
}
const settings=thread=>{const {instanceId,model,options}=thread.modelSelection;return {name:(thread.title||'Conversation').trim().slice(0,100)||'Conversation',t3ProjectId:thread.projectId,instanceIds:[instanceId],bindings:{[instanceId]:thread.id},model,options:options||[],runtimeMode:thread.runtimeMode};};

export async function syncGoals(engine,now=Date.now()) {
  const {store,t3}=engine;if(t3.compatibility?.protocol!==2)return;
  const threads=t3.shell?.threads||[],goals=store.list('projects'),runs=engine.runs();
  const managed=new Set(runs.filter(r=>activeStatuses.includes(r.status)).map(r=>r.threadId)),tests=new Set(runs.filter(r=>r.single).map(r=>r.threadId));
  for(const ignored of store.list(IGNORED))if(!threads.some(t=>t.id===ignored.id))store.remove(IGNORED,ignored.id);
  for(const goal of goals.filter(g=>g.origin==='t3'))if(!threads.some(t=>goalThreads(goal).includes(t.id)&&listable(t))&&!runs.some(r=>r.projectId===goal.id&&activeStatuses.includes(r.status))){
    store.remove('projects',goal.id);store.log('project',`Conversation removed from T3: ${goal.name}`,{projectId:goal.id});
  }
  for(const thread of threads.filter(listable)){
    if(managed.has(thread.id)||!thread.modelSelection?.instanceId)continue;
    const goal=ownerOf(goals,thread.id);
    // One unreadable conversation must not hide the others. It is read again at the next check.
    try{goal?await follow(engine,goal,thread,now):!tests.has(thread.id)&&await discover(engine,thread);}catch{/* See above. */}
  }
}

async function discover(engine,thread) {
  const {store,t3}=engine,kind=goalKind(thread);
  // A finished persistent conversation is an ordinary one until it works again.
  if(!kind||kind==='persistent'&&!isBusy(thread)&&thread.status!=='limited')return;
  const ignored=store.get(IGNORED,thread.id);
  if(ignored){if(ignored.runId===(thread.latestRunId||null))return;store.remove(IGNORED,thread.id);}
  const workspaceRoot=t3.shell.projects.find(p=>p.id===thread.projectId)?.workspaceRoot||'',text=instructions({...await t3.readThread(thread.id),title:thread.title});
  const at=new Date().toISOString(),values=settings(thread);
  const goal={id:randomUUID(),origin:'t3',...values,goal:text,nativeObjectives:{[values.instanceIds[0]]:text},existingThreadId:thread.id,workspaceRoot,repositoryRoot:workspaceRoot,
    maxTurns:0,maxMinutes:0,when:'now',state:'paused',reason:null,following:isBusy(thread)?thread.activeRunId||thread.latestRunId:null,createdAt:at,updatedAt:at};
  goal.native=!!thread.goal;if(!goal.following)Object.assign(goal,ending(engine,thread,goal));
  store.put('projects',goal);store.log('project',`Goal found in T3: ${goal.name}`,{projectId:goal.id,threadId:thread.id});
}

async function follow(engine,goal,thread,now) {
  const before=JSON.stringify(goal);
  if(goal.origin==='t3')Object.assign(goal,settings(thread));
  if(isBusy(thread)){
    const run=thread.activeRunId||thread.latestRunId;goal.idleSince=null;
    if(goal.following!==run){
      // The user started this turn in T3. Work on it counts as the goal's work.
      if(goalKind(thread)||goal.origin==='t3'){
        if(goal.origin==='t3'){goal.goal=instructions({...await engine.t3.readThread(thread.id),title:thread.title});goal.nativeObjectives={[thread.modelSelection.instanceId]:goal.goal};}
        if(goal.state!=='ready')goal.state='paused';goal.reason=null;
      }
      goal.following=run;goal.native=false;
    }
    if(thread.goal)goal.native=true;
  }else if(goal.following){
    const idle=thread.goal?.status==='active'&&!['limited','interrupted','failed'].includes(thread.status);
    if(idle&&!goal.idleSince)goal.idleSince=new Date(now).toISOString();
    if(!idle||now-Date.parse(goal.idleSince)>=IDLE_MS){
      Object.assign(goal,ending(engine,thread,goal),{following:null,idleSince:null,lastSentMessages:{},nextEligibleAt:null});
      engine.store.log('turn',`${goal.reason||'Turn ended in T3.'} ${goal.name}`,{projectId:goal.id,threadId:thread.id});
    }
  }
  if(JSON.stringify(goal)!==before)engine.store.put('projects',goal);
}

// What a turn started in T3 leaves. An active goal continues after a limit or a
// restart; a Stop by the user, an error or the end of the work never restarts it.
function ending(engine,thread,goal) {
  const status=thread.goal?.status,waits=text=>({state:goal.state==='ready'?'ready':'paused',reason:text});
  if(status==='complete')return {state:'completed',reason:'Completed in T3.'};
  if(thread.status==='limited'||status==='usage_limited'||thread.usageLimitResetAt&&thread.status!=='completed')return waits('Stopped by the usage limit.');
  if(thread.latestRunStopRequested)return {state:'paused',reason:'Stopped in T3.'};
  if(thread.status==='interrupted')return waits('Interrupted in T3.');
  if(thread.status==='failed')return {state:'blocked',reason:'The turn failed in T3.'};
  if(status==='blocked')return {state:'blocked',reason:thread.goal.lastCheck||'Blocked in T3.'};
  if(status==='paused'||status==='budget_limited')return {state:'paused',reason:'Paused in T3.'};
  if(status==='active')return waits('Idle in T3.');
  // A status this version does not know: never report it as finished work.
  if(status)return {state:'paused',reason:'Stopped in T3.'};
  // Codex and Claude keep a completed goal. Antigravity removes it once it is met.
  if(goal.origin==='t3'&&goal.native&&engine.accounts().flatMap(a=>a.instances).find(i=>i.id===thread.modelSelection?.instanceId)?.driver!=='antigravity')return {state:'paused',reason:'Goal removed in T3.'};
  // The user changed the effort in T3: this is an ordinary conversation again.
  if(goal.origin!=='t3'&&!goalKind(thread))return {state:'paused',reason:'Human intervention in T3.'};
  return {state:'completed',reason:'Completed in T3.'};
}

// Remove a goal from the list without touching T3. New work there lists it again.
export function forgetGoal(engine,goal) {
  for(const id of goalThreads(goal)){const thread=engine.t3.shell?.threads?.find(t=>t.id===id);if(thread)engine.store.put(IGNORED,{id,runId:thread.latestRunId||null});}
  engine.store.remove('projects',goal.id);
}

// T3's side of a goal that Quotaburn is not running itself.
export function liveState(engine,goal,holds) {
  const thread=(engine.t3.shell?.threads||[]).find(t=>goalThreads(goal).includes(t.id)&&isBusy(t));if(!thread)return null;
  const held=holds.find(h=>h.threadId===thread.id);
  return {threadId:thread.id,status:held?'held':thread.hasPendingApprovals?'waiting-approval':thread.hasPendingUserInput?'waiting-input':'running',
    since:thread.activityRunStartedAt||thread.latestRunStartedAt||null,pausing:!held&&!!engine.store.get('pauses',thread.id),hold:held?{pause:held.pause,reason:held.reason,until:held.until}:null};
}
