import { overlappingWorkspace } from './platform.mjs';
import { randomUUID } from 'node:crypto';
import { isBusy, userIntervened, campaignEnd, plan, quotaWindowsValid, weeklyKeep } from './planner.mjs';
import { extraQuotaBlock,readingMaxAge,unstarted } from './providers.mjs';
import { nativeSessions } from './gate.mjs';
import { earliest,nextAccount,otherAccounts,sharedAccounts,staysOn } from './shared.mjs';
import { goalKind,persistentEffort } from './goals.mjs';

const iso=()=>new Date().toISOString();
const workStates=new Set(['queued','preparing','starting','running','waiting']);
const finishedStates=new Set(['completed','interrupted','failed','cancelled','limited','rolled_back']);
// Small internal backoff after a managed run ends; quota resets still control
// eligibility independently. Never inserted between native goal phases.
export const RUN_RETRY_DELAY_MS=10000;
// Time for the current model response to reach the next hook before using Stop.
export const HOLD_GRACE_MS=180000;
export const HOLD_TOOL_GRACE_MS=1800000;
const toolItems=new Set(['command_execution','file_change','file_search','web_search','dynamic_tool']);
// T3 trims the command argument when persisting native goals. Keep the outgoing
// text untouched and normalize only comparisons used for ownership and resume.
const sameGoal=(a,b)=>typeof a==='string'&&typeof b==='string'&&a.trim()===b.trim();

export async function launchV2(project,account,campaign,{single=false}={}) {
  this.validateModel(project);
  if(this.requireWatchdog){const guard=this.store.get('watchdog','global');if(!guard||Date.now()-Date.parse(guard.checkedAt)>15000)throw new Error('Quotaburn watchdog is not ready.');try{if(process.env.QP_WATCHDOG_MODE!=='external')process.kill(guard.pid,0);}catch{throw new Error('Quotaburn watchdog is not running.');}}
  const instance=account.instances.find(i=>project.instanceIds.includes(i.id));
  if(!instance)throw new Error('Account not allowed for this goal.');
  // Persistent effort is one long turn: the goal is an ordinary message, without /goal.
  const persistent=!single&&persistentEffort(project.options),native=!single&&!persistent;
  if(native&&!instance.nativeGoals)throw new Error('This T3 provider does not advertise native /goal support. Single turns remain available.');
  // Protect only projects that the user has explicitly selected for managed work.
  await this.t3.protectProject(project.t3ProjectId);
  // A single turn must never wake a Claude goal left on a bound conversation.
  let threadId=single?null:project.bindings?.[instance.id]||project.existingThreadId||null;
  let thread=threadId?await this.t3.readThread(threadId):null;
  if(thread){
    if(isBusy(thread)||thread.archivedAt)throw new Error('Conversation is busy or archived.');
    if(thread.modelSelection?.instanceId!==instance.id)throw new Error('The conversation account has changed.');
    const previous=project.lastSentMessages?.[instance.id];
    const human=thread.messages.filter(m=>m.role==='user'&&(!m.createdBy||m.createdBy==='user')).at(-1);
    if(previous&&human?.id!==previous){project.state='paused';project.reason='Human intervention in T3.';this.store.put('projects',project);throw new Error(project.reason);}
    if(native&&thread.goal&&!sameGoal(thread.goal.objective,project.nativeObjectives?.[instance.id]))throw new Error('This native goal is not owned by Quotaburn. Use a dedicated conversation.');
  }
  const objective=project.goal;
  const resumes=native&&thread?.goal&&sameGoal(thread.goal.objective,objective)&&thread.goal.status!=='complete';
  // Claude retains its native goal across Stop and resumes on the next message.
  // Antigravity keeps its goal after Stop, but T3 then stops reporting it.
  const stopped=native&&instance.driver==='antigravity'&&thread&&!thread.goal&&project.stoppedGoals?.[instance.id]===threadId&&sameGoal(project.nativeObjectives?.[instance.id],objective);
  const given=persistent&&!!thread&&sameGoal(project.nativeObjectives?.[instance.id],objective);
  const text=native?(resumes||stopped?(instance.driver==='codex'?'/goal resume':'Continue.'):`/goal ${objective}`):given?'Continue.':project.goal;
  threadId ||= randomUUID();
  const run={id:randomUUID(),wireProtocol:2,native,persistent,projectId:project.id,projectName:project.name,accountId:account.id,instanceId:instance.id,driver:instance.driver,
    campaignId:campaign?.id||null,threadId,messageId:randomUUID(),commandId:randomUUID(),createCommandId:randomUUID(),
    status:'prepared',startedAt:iso(),baselineUserIds:(thread?.messages||[]).filter(m=>m.role==='user').map(m=>m.id),single,
    model:project.model,maxMinutes:project.maxMinutes,nativeTurnIds:[],countedTurns:0,objective:native?objective:null};
  // A single turn also runs for a goal that is not activated. Pausing it still stops it.
  if(single&&project.state==='paused')run.inactiveGoal=true;
  run.now=!single&&!campaign&&project.when==='now';
  weeklyKeep(run,account,this.policy(account.id));
  const modelSelection={instanceId:instance.id,model:project.model,options:project.options};
  run.command={type:'message.dispatch',commandId:run.commandId,threadId,messageId:run.messageId,text,attachments:[],modelSelection,dispatchMode:{type:'start_immediately'}};
  this.store.put('runs',run);
  if(!single){project.bindings={...project.bindings,[instance.id]:threadId};project.lastSentMessages={...project.lastSentMessages,[instance.id]:run.messageId};
    project.nativeObjectives={...project.nativeObjectives,[instance.id]:objective};if(project.stoppedGoals){const {[instance.id]:_,...rest}=project.stoppedGoals;project.stoppedGoals=rest;}this.store.put('projects',project);}
  try{
    if(!thread)await this.t3.dispatch({type:'thread.create',commandId:run.createCommandId,threadId,projectId:project.t3ProjectId,title:project.name,modelSelection,runtimeMode:project.runtimeMode,interactionMode:'default',branch:null,worktreePath:null});
    else{
      await this.t3.dispatch({type:'thread.runtime-mode.set',commandId:randomUUID(),threadId,runtimeMode:project.runtimeMode});
      await this.t3.dispatch({type:'thread.model-selection.set',commandId:randomUUID(),threadId,modelSelection});
    }
    await this.t3.dispatch(run.command);
    run.status='running';this.store.put('runs',run);project.lastRunAt=run.startedAt;this.store.put('projects',project);
    this.store.log('launch',`${native?'Native goal':persistent?'Persistent work':'Turn'} started: ${project.name}`,{runId:run.id,threadId});
  }catch(error){run.status='unknown';run.error='Submission uncertain: check the conversation before retrying.';this.store.put('runs',run);this.store.log('uncertain',run.error,{runId:run.id},'error');throw error;}
  return run;
}

export async function stopNativeRun(run,reason) {
  // Persist the stop before I/O. A lost acknowledgement must not lose the stop intent.
  run.stopCommandId ||= randomUUID();run.stopReason=reason;run.status='interrupting';this.store.put('runs',run);
  const thread=await this.t3.readThread(run.threadId);
  if(userIntervened(thread,run))return;
  const owned=ownedNativeRuns(thread,run);
  const current=(thread.runs||[]).filter(r=>owned.has(r.id)).sort((a,b)=>b.ordinal-a.ordinal)[0];
  if(!current)return; // Submission is still uncertain. Keep the stop durable.
  run.nativeRunId=current.id;this.store.put('runs',run);
  if(!workStates.has(current.status)&&thread.goal?.status!=='active')return;
  await this.t3.interrupt(run.threadId,current.id,{commandId:run.stopCommandId});
}

export function ownedNativeRuns(thread,run){
  const owned=new Set((thread.runs||[]).filter(r=>r.userMessageId===run.messageId).map(r=>r.id));
  let added=true;while(added){added=false;for(const r of thread.runs||[]){if(!owned.has(r.id)&&[r.restartContinuationOfRunId,r.usageLimitContinuationOfRunId].some(id=>owned.has(id))){owned.add(r.id);added=true;}}}
  return owned;
}

function finish(engine,run,p,status,reason){
  run.status=status;run.endedAt=iso();run.hold=null;
  if(run.native&&run.driver==='antigravity'&&status==='interrupted')p.stoppedGoals={...p.stoppedGoals,[run.instanceId]:run.threadId};
  p.nextEligibleAt=new Date(Date.now()+RUN_RETRY_DELAY_MS).toISOString();
  if(reason){p.state=reason.state;p.reason=reason.text;}
  engine.store.put('runs',run);engine.store.put('projects',p);
  engine.store.log('turn',`${run.native?'Native goal':run.persistent?'Persistent work':'Turn'} ${status}: ${p.name}`,{runId:run.id,projectId:p.id});
}

function holdUntil(a,policy,{stale,limit}){
  if(stale||!limit||!a?.session||100-a.session.usedPercent>policy.sessionReserve)return null;
  return a.session.resetsAt||null;
}

// Suspend through the agent's hook when it answers, and use Stop otherwise.
// Returns the visible status while the run is suspended or about to be.
function holdRun(engine,run,p,thread,owned,hold){
  const seen=engine.gate?.lastSeen(run.id)||0;if(seen)run.hookSeenAt=new Date(seen).toISOString();
  const held=!!hold&&!!engine.gate?.holding(run.id);
  if(held&&!run.heldSince){run.heldSince=iso();engine.store.log('hold',`On hold: ${p.name}`,{runId:run.id,projectId:p.id});}
  if(!held&&run.heldSince){run.heldMs=(run.heldMs||0)+Date.now()-Date.parse(run.heldSince);run.heldSince=null;engine.store.log('hold',`Resumed: ${p.name}`,{runId:run.id,projectId:p.id});}
  if(!hold||!run.hookSeenAt){run.hold=null;return null;}
  run.hold={...hold,since:run.hold?.since||iso()};
  if(held){run.hold.since=iso();return 'held';}
  const waited=Date.now()-Date.parse(run.hold.since);
  const tool=thread.turnItems?.some(i=>owned.has(i.runId)&&toolItems.has(i.type)&&['pending','running','waiting'].includes(i.status));
  // Nothing is consumed while a tool runs or T3 waits for the user.
  if(waited<(tool||thread.hasPendingApprovals||thread.hasPendingUserInput?HOLD_TOOL_GRACE_MS:HOLD_GRACE_MS))return thread.hasPendingApprovals?'waiting-approval':thread.hasPendingUserInput?'waiting-input':'running';
  run.hold=null;return null;
}

// After the provider's own limit, a shared profile can continue on another account.
// Wait for new readings first: they decide which one.
const retryAt=(engine,run,a)=>nextAccount(engine,run)?new Date(Date.now()+2*engine.store.settings().pollSeconds*1000).toISOString():a?.session?.resetsAt||new Date(Date.now()+300000).toISOString();

export async function pollNativeRun(run,{changed=false}={}) {
  const p=this.store.get('projects',run.projectId);if(!p)return;
  let thread;
  try{thread=await this.t3.readThread(run.threadId);}catch(error){run.error='T3 state unavailable; submission is not retried.';this.store.put('runs',run);return;}
  run.lastObservedAt=iso();
  if(userIntervened(thread,run)||(run.native&&thread.goal&&!sameGoal(thread.goal.objective,run.objective))){
    // The user continues the same work in T3: follow it there, and keep the goal active.
    const continues=p.state==='ready'&&!run.single&&goalKind(thread)&&(!thread.goal||!run.native||sameGoal(thread.goal.objective,run.objective));
    finish(this,run,p,'handed-off',continues?null:{state:'paused',text:'Human intervention in T3.'});return;
  }
  const message=thread.messages.find(m=>m.id===run.messageId);
  if(!message){if(Date.now()-Date.parse(run.startedAt)>30000){run.status='unknown';this.store.put('runs',run);}return;}
  const owned=ownedNativeRuns(thread,run);
  const current=(thread.runs||[]).filter(r=>owned.has(r.id)).sort((a,b)=>b.ordinal-a.ordinal)[0];
  if(!current){run.status='unknown';this.store.put('runs',run);return;}
  run.nativeRunId=current.id;run.turnId=current.id;
  const roots=new Set(thread.runs.filter(r=>owned.has(r.id)).map(r=>r.rootNodeId).filter(Boolean));
  const turns=thread.providerTurns.filter(t=>roots.has(t.nodeId)&&t.nativeTurnRef);
  const ids=[...new Set([...(run.nativeTurnIds||[]),...turns.map(t=>t.id)])];
  p.turns=(p.turns||0)+Math.max(0,ids.length-(run.countedTurns||0));run.nativeTurnIds=ids;run.countedTurns=ids.length;
  run.output=thread.messages.filter(m=>m.role==='assistant'&&owned.has(m.runId)).map(m=>m.text).join('\n').slice(-6000);
  run.goal=thread.goal;run.nativeSessions=nativeSessions(thread);
  run.now=!run.single&&!run.campaignId&&p.when==='now';
  const a=this.accounts().find(a=>a.id===run.accountId),policy=this.policy(run.accountId);
  const c=run.campaignId?this.store.get('campaigns',run.campaignId):null;
  const keep=a?.weekly?weeklyKeep(run,a,policy):policy.weeklyReserve;
  const latestNative=[...turns].sort((a,b)=>Date.parse(b.startedAt)-Date.parse(a.startedAt))[0];
  if(run.holdTurn!==latestNative?.id){run.holdTurn=latestNative?.id;run.heldMs=0;}
  const heldMs=(run.heldMs||0)+(run.heldSince?Date.now()-Date.parse(run.heldSince):0);
  const expired=run.maxMinutes>0&&Date.now()-Date.parse(latestNative?.startedAt||run.startedAt)-heldMs>run.maxMinutes*60000;
  const stale=!a||!a.checkedAt||!Number.isFinite(Date.parse(a.checkedAt))||Date.now()-Date.parse(a.checkedAt)>readingMaxAge(a,300000);
  const invalidQuota=a&&(!quotaWindowsValid(a)||['auth','unknown'].includes(plan(a,policy,c).code)||Date.parse(a.checkedAt)>Date.now()+60000||[a.session,a.weekly].some(w=>w&&!unstarted(w)&&(!Number.isFinite(Date.parse(w.resetsAt))||Date.parse(w.resetsAt)<=Date.now())));
  const limit=a&&(invalidQuota||extraQuotaBlock(a,policy)||a.unavailable||!a.weekly||100-a.weekly.usedPercent<=keep||a.session&&100-a.session.usedPercent<=policy.sessionReserve);
  const shareUsed=!c&&a?.weekly&&100-a.weekly.usedPercent<=keep&&100-a.weekly.usedPercent>policy.weeklyReserve;
  // The weekly budget ends the work. Other limits only suspend it.
  const extra=a&&extraQuotaBlock(a,policy);
  const spent=a?.weekly&&100-a.weekly.usedPercent<=keep||extra?.code==='reserve'&&extra.kind!=='session'||a&&plan(a,policy,c).code==='auth';
  const working=workStates.has(current.status)||!finishedStates.has(current.status);
  const others=otherAccounts(this,run),source=sharedAccounts(this.accounts(),run.instanceId).find(m=>m.account.id===run.accountId)?.source;
  const refused=!!source&&!!this.gate?.failed(source);
  // Keep the account that waited, when its own session is about to start again.
  const stays=!!source&&this.profile(run.instanceId).stay&&limit&&!stale&&!refused&&!spent&&!extra&&!a.unavailable&&100-a.session?.usedPercent<=policy.sessionReserve&&staysOn(a.session.resetsAt,!!run.heldSince);
  const wish=!changed&&working&&!run.stopReason&&source?this.gate?.wish(run.instanceId,run.threadId,source):null,wished=wish&&others.find(m=>m.source===wish&&m.ready);
  if(wish&&!wished)this.gate.dropWish(run.instanceId,wish);
  if(!changed&&working&&!run.stopReason&&(wished||!stays&&(limit||stale||refused))){
    const next=wished||nextAccount(this,run);
    if(next){
      run.accountId=next.account.id;run.campaignId=next.campaignId;delete run.week;run.hold=null;
      this.store.put('runs',run);this.store.put('projects',p);
      this.store.log('account',`Account changed to ${this.gate?.name(next.source)||next.account.name}: ${p.name}`,{runId:run.id,projectId:p.id});
      return pollNativeRun.call(this,run,{changed:true});
    }
  }
  // Another account of a shared profile only waits for its session: keep the turn open.
  const waiting=others.filter(m=>m.decision.code==='session').map(m=>m.decision.nextAt);
  const campaignStopped=run.campaignId&&(!c||!c.enabled||['paused','completed'].includes(c.status)||(campaignEnd(c)&&Date.parse(campaignEnd(c))<=Date.now())||(c.maxPoints!=null&&(c.consumedPoints||0)>=c.maxPoints));
  const summaries=turns.filter(t=>t.status==='completed').map(t=>thread.messages.filter(m=>m.role==='assistant'&&m.nativeTurnId===t.id).map(m=>m.text).join(' ').replace(/\s+/g,' ').trim()).filter(Boolean).slice(-3);
  const repeated=summaries.length===3&&summaries.every(x=>x===summaries[0]);
  const turnsLimited=run.native&&p.maxTurns>0&&(p.turns>p.maxTurns||p.turns>=p.maxTurns&&latestNative?.status==='completed');
  const settings=this.store.settings();
  const prohibited=settings.mode==='paused'||(!run.single&&settings.mode!=='active')||p.state==='paused'&&!run.inactiveGoal||policy.paused;
  // The user chose to run this goal now, beside other conversations.
  const otherWork=!run.now&&(this.t3.shell?.threads||[]).some(t=>t.id!==run.threadId&&t.lineage?.rootThreadId!==run.threadId&&isBusy(t)&&
    (this.t3.remote||a?.instances.some(i=>i.id===t.modelSelection?.instanceId)||(this.t3.shell.projects||[]).some(s=>s.id===t.projectId&&overlappingWorkspace(s.workspaceRoot,p.repositoryRoot))));
  const guard=this.store.get('watchdog','global');
  const guardAbsent=this.requireWatchdog&&(!guard||!Number.isFinite(Date.parse(guard.checkedAt))||Date.now()-Date.parse(guard.checkedAt)>15000);
  const unsafeRecovery=this.t3.rawConfig?.settings?.autoResumeLimitedThreads===true;
  let reason=run.stopReason;
  if(!reason){reason=repeated?'Three identical native summaries: check progress.':prohibited?'Managed work paused.':guardAbsent?'Quotaburn watchdog unavailable.':unsafeRecovery?'Disable automatic usage-limit recovery in T3.':expired?'Maximum native turn duration reached.':stale?'Quotas have been unavailable for too long.':campaignStopped?(c?.reason||'Campaign stopped.'):limit?(a?.unavailable||(shareUsed?'Weekly share used.':'Quota limit reached.')):turnsLimited?'Native turn limit reached.':otherWork?'Manual work takes priority.':refused?'Could not change account.':null;}
  // Never infer completion from the end of one phase: native goals own their lifecycle.
  const goalWorking=run.native&&thread.goal?.status==='active'&&working;
  const mustStop=run.stopReason||repeated||prohibited||guardAbsent||unsafeRecovery||expired||campaignStopped||turnsLimited||spent&&!waiting.length;
  const holding=working&&holdRun(this,run,p,thread,owned,!mustStop&&reason?{reason,until:stays?a.session.resetsAt:earliest(spent?null:holdUntil(a,policy,{stale,limit}),...waiting)}:null);
  if(holding){run.status=holding;this.store.put('runs',run);this.store.put('projects',p);return;}
  if((working||goalWorking)&&reason){
    this.store.put('projects',p);
    if(expired||turnsLimited||repeated){p.state=repeated?'blocked':'paused';p.reason=reason;this.store.put('projects',p);}
    await stopNativeRun.call(this,run,reason);return;
  }
  if(working){
    run.status=thread.hasPendingApprovals?'waiting-approval':thread.hasPendingUserInput?'waiting-input':'running';
    this.store.put('runs',run);this.store.put('projects',p);return;
  }
  if(current.status==='limited'&&thread.limitRecovery?.autoResume){
    await this.t3.dispatch({type:'thread.metadata.update',commandId:randomUUID(),threadId:run.threadId,
      limitRecovery:{runId:current.id,resetAt:thread.limitRecovery.resetAt,autoResume:false,snooze:false}});
  }
  if(reason){finish(this,run,p,'interrupted',expired||turnsLimited||repeated?{state:repeated?'blocked':'paused',text:reason}:null);return;}
  if(thread.goal?.status==='usage_limited'){finish(this,run,p,'interrupted',null);p.nextEligibleAt=retryAt(this,run,a);this.store.put('projects',p);return;}
  if(current.status==='interrupted'&&run.native&&thread.goal?.status==='active'){finish(this,run,p,'interrupted',null);return;}
  if(current.status==='limited'&&thread.goal?.status!=='complete'){finish(this,run,p,'interrupted',null);p.nextEligibleAt=retryAt(this,run,a);this.store.put('projects',p);return;}
  if(current.status==='failed'){run.error='T3 run failed.';finish(this,run,p,'error',{state:'blocked',text:run.error});return;}
  if(run.persistent&&current.status==='interrupted'){
    const stopped=(this.t3.shell?.threads||[]).find(t=>t.id===run.threadId)?.latestRunStopRequested;
    finish(this,run,p,'interrupted',stopped?{state:'paused',text:'Stopped in T3.'}:null);return;
  }
  if(!run.native){finish(this,run,p,'completed',{state:'completed',text:run.persistent?'Persistent work completed.':'Single turn completed.'});return;}
  // Antigravity works until its goal is met, then T3 removes the goal.
  if(run.driver==='antigravity'&&!thread.goal){finish(this,run,p,current.status==='completed'?'completed':'interrupted',current.status==='completed'?{state:'completed',text:'Native goal completed.'}:{state:'paused',text:'Turn interrupted in T3.'});return;}
  switch(thread.goal?.status){
    case 'complete':finish(this,run,p,'completed',{state:'completed',text:'Native goal completed.'});break;
    case 'blocked':finish(this,run,p,'completed',{state:'blocked',text:thread.goal.lastCheck||'Native goal blocked.'});break;
    case 'usage_limited':
      finish(this,run,p,'interrupted',null);p.nextEligibleAt=retryAt(this,run,a);this.store.put('projects',p);break;
    case 'paused':case 'budget_limited':finish(this,run,p,'interrupted',{state:'paused',text:'Native goal paused in T3.'});break;
    default:finish(this,run,p,'interrupted',{state:'paused',text:'Native goal state needs review in T3.'});
  }
}
