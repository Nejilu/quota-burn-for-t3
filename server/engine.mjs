import { overlappingWorkspace } from './platform.mjs';
import { launchV2,pollNativeRun,stopNativeRun,RUN_RETRY_DELAY_MS } from './native-engine.mjs';
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { defaultPolicy,mergeLimits,projectSchema,campaignSchema,policySchema } from './schema.mjs';
import { plan,planNow,weeklyKeep,quotaWindowsValid,selectCampaign,isBusy,userIntervened,progressResult,campaignEnd,campaignStarted,activeStatuses } from './planner.mjs';
import { weekPlan } from './week.mjs';
import { Gate } from './gate.mjs';
import { otherAccounts,sharedAccounts } from './shared.mjs';
import { withCodex,creditsView } from './codex.mjs';
import { withClaude } from './claude.mjs';
import { providerOf,driverOf,extraQuotaBlock,readingMaxAge,sessionSpent,afterReset } from './providers.mjs';
import { englishRecord } from './legacy-messages.mjs';
import { VERSION } from './paths.mjs';
import { Usage } from './usage.mjs';
import { forgetGoal,goalThreads,listable,liveState,ownerOf,persistentEffort,syncGoals } from './goals.mjs';
const execute=promisify(execFile);
const nowISO=()=>new Date().toISOString();
// Close to a limit, a long turn can spend several points between two readings.
const NEAR_POINTS=15,NEAR_POLL_MS=20000;

// Goal state is the only scheduling switch. Preserve old opt-outs as a pause,
// rather than silently enabling definitions saved with the retired switches.
function cleanGoal(project){
  const {enabled,repeat,continuation,priority,cooldownSeconds,...goal}=project;
  if(goal.state==='ready'&&(enabled===false||repeat===false)){
    goal.state='paused';goal.reason='Paused.';
  }
  return goal;
}

export class Engine {
  constructor(store,t3,{codex=withCodex,claude=withClaude,requireWatchdog=process.env.QP_WATCHDOG_ENABLED==='1'}={}){this.store=store;this.t3=t3;this.codex=codex;this.claude=claude;this.requireWatchdog=requireWatchdog;this.connected=false;this.error=null;this.lastRefresh=0;this.lastAttempt=0;this.chain=Promise.resolve();this.decisions=[];this.stopping=false;this.gate=new Gate(this);this.usage=new Usage(this);for(const old of store.list('policies')){const merged=mergeLimits(old);if(merged)store.put('policies',merged);}for(const p of store.list('projects'))if(['enabled','repeat','continuation','priority','cooldownSeconds'].some(k=>Object.hasOwn(p,k)))store.put('projects',cleanGoal(p));const selected=store.list('projects').filter(p=>p.state==='ready');if(selected.length>1)for(const p of selected)store.put('projects',{...p,state:'paused',reason:'Choose one active goal.'});for(const intent of store.list('resets').filter(r=>r.status==='prepared'))store.put('resets',{...intent,status:'unknown',error:'Restart during a reset: retry the same intent.'});}
  serial(fn){const next=this.chain.then(fn);this.chain=next.catch(()=>{});return next;}
  accounts(){return (this.t3.accounts.length?this.t3.accounts:this.store.list('accounts')).map(a=>afterReset(this.gate.latest(a)));}
  // `stay`: two sessions in a row on each account of a shared profile.
  // `use`: the account the user asked for, until the running conversations are on it.
  profile(id){return {stay:true,...this.store.get('profiles',id),id};}
  setProfile(id,{stay,use}){
    const members=sharedAccounts(this.accounts(),id),{use:asked,moved,...profile}={...this.store.get('profiles',id),id};
    if(!members.length||stay!==undefined&&typeof stay!=='boolean'||stay===undefined&&use===undefined)throw new Error('Unknown shared profile.');
    if(stay!==undefined)Object.assign(profile,{stay,...(asked?{use:asked,moved}:{})});
    else if(use!==null){
      const member=members.find(m=>m.account.id===use);if(!member)throw new Error('Unknown account.');
      const run=this.runs().find(r=>r.instanceId===id&&r.accountId!==use&&activeStatuses.includes(r.status)),other=run&&otherAccounts(this,run).find(m=>m.source===member.source);
      const block=this.gate.unusable(member)||(run&&!other?.ready?other?.decision.reason||'This account is not available.':null);
      if(block)throw new Error(block);
      profile.use=member.source;
    }
    return this.store.put('profiles',profile);
  }
  activeGoal(){return this.store.list('projects').find(p=>p.state==='ready')||null;}
  policy(id){const account=this.accounts().find(a=>a.id===id);return {...defaultPolicy(),windowWeeklyPoints:providerOf(account)?.windowWeeklyPoints||16,...this.store.get('policies',id),id};}
  runs(){return this.store.list('runs').sort((a,b)=>b.startedAt.localeCompare(a.startedAt));}
  // Accounts in use that come close to a threshold. Claude's own reading is cached: asking again is useless.
  near(now=Date.now()){
    const busy=new Set((this.t3.shell?.threads||[]).filter(isBusy).map(t=>t.modelSelection?.instanceId));
    return this.accounts().filter(a=>driverOf(a)!=='claudeAgent'&&a.instances.some(i=>busy.has(i.id))&&now-Date.parse(a.checkedAt)>=NEAR_POLL_MS).filter(a=>{
      const p=this.policy(a.id),left=(w,keep)=>w?100-w.usedPercent-keep:Infinity;
      return left(a.session,p.sessionReserve)<NEAR_POINTS||left(a.weekly,p.weeklyReserve)<NEAR_POINTS/3;
    });
  }
  async refreshNear(){
    const now=Date.now(),near=now-(this.lastNear||0)<NEAR_POLL_MS?[]:this.near(now);if(!near.length)return;
    this.lastNear=now;await this.t3.connect(true,new Set(near.flatMap(a=>a.instances.filter(i=>!i.shared).map(i=>i.id))));
    for(const a of this.t3.publicAccounts())this.store.put('accounts',a);
  }
  async refresh(){this.lastAttempt=Date.now();try{const result=await this.t3.connect(true);this.connected=true;this.error=null;this.lastRefresh=Date.now();for(const a of this.t3.publicAccounts()){this.store.put('accounts',a);this.store.sample(a);this.usage.measure(a);}this.store.keep('accounts',this.t3.publicAccounts().map(a=>a.id));this.updateCampaigns();this.store.log('refresh','Quotas and projects synced with T3.');return result;}catch(e){this.connected=false;if(this.error!==e.message)this.store.log('connection',e.message,{},'error');this.error=e.message;throw e;}}
  updateCampaigns(){const now=Date.now(),active=this.store.settings().mode==='active';for(const c of this.store.list('campaigns')){if(!c.enabled||c.status==='completed'||c.status==='paused')continue;let reason=null;if(campaignEnd(c)&&Date.parse(campaignEnd(c))<=now)reason='End date reached.';if(active&&campaignStarted(c,now)){c.baselines??={};for(const a of this.accounts().filter(a=>c.accountIds.includes(a.id)&&a.weekly)){const current={used:a.weekly.usedPercent,epoch:a.weekly.resetsAt||null},old=c.baselines[a.id];if(old){if(old.epoch&&current.epoch&&Math.abs(Date.parse(old.epoch)-Date.parse(current.epoch))>60000||current.used<old.used){if(!c.continueAfterReset)reason='Weekly reset detected: campaign completed.';else c.consumedPoints=(c.consumedPoints||0)+Math.max(0,current.used);}else c.consumedPoints=(c.consumedPoints||0)+Math.max(0,current.used-old.used);}c.baselines[a.id]=current;}if(c.maxPoints!=null&&(c.consumedPoints||0)>=c.maxPoints)reason='Cumulative cap reached.';const allReserved=c.accountIds.every(id=>{const a=this.accounts().find(a=>a.id===id);return a?.weekly&&100-a.weekly.usedPercent<=this.policy(id).weeklyReserve;});if(allReserved&&(c.resetRule.mode==='never'||(c.resetCount||0)>=c.resetRule.maxResets))reason='Weekly limit reached.';}
      if(reason){c.status='completed';c.reason=reason;this.store.log('campaign',`${c.name} : ${reason}`,{campaignId:c.id});}this.store.put('campaigns',c);}}
  // Campaigns reserved for other goals do not apply to the active one.
  decisionFor(a,goal=this.activeGoal()){
    const campaigns=this.store.list('campaigns').filter(c=>!goal||!c.projectIds?.length||c.projectIds.includes(goal.id)),campaign=selectCampaign(campaigns,a.id),policy=this.policy(a.id);
    const own=!campaign&&!!goal&&a.instances.some(i=>goal.instanceIds.includes(i.id)),now=own&&goal.when==='now';
    if(own&&goal.when==='campaign'&&!policy.paused){
      const next=campaigns.filter(c=>c.enabled&&!['completed','paused'].includes(c.status)&&c.accountIds.includes(a.id)&&Date.parse(c.startsAt)>Date.now()).map(c=>c.startsAt).sort()[0];
      return {accountId:a.id,code:'campaign',shouldRun:false,reason:next?'Waiting for the start of its campaign.':'Waiting for a campaign.',nextAt:next,campaignId:null,campaignName:null};
    }
    return {...(now?planNow(a,policy):plan(a,policy,campaign)),now,campaignId:campaign?.id||null,campaignName:campaign?.name||null};
  }
  snapshot(){const accounts=(this.t3.accounts.length?this.t3.publicAccounts():this.store.list('accounts')).map(a=>afterReset(this.gate.latest(a))),holds=this.gate.list(),shell=this.t3.shell,goals=this.store.list('projects');return {version:VERSION,settings:this.store.settings(),connection:{connected:this.connected,error:this.error,lastRefresh:this.lastRefresh?new Date(this.lastRefresh).toISOString():null,origin:this.t3.publicOrigin||this.t3.origin,remote:!!this.t3.remote,serverVersion:this.t3.descriptor?.serverVersion,protocol:this.t3.compatibility?.protocol,nativeGoals:this.t3.compatibility?.nativeGoals||false},accounts:accounts.map(a=>({...a,policy:this.policy(a.id),week:quotaWindowsValid(a)?weekPlan(a,this.policy(a.id)):null,history:this.store.history(a.id),credits:this.store.get('credits',a.id),decision:this.decisions.find(d=>d.accountId===a.id)||this.decisionFor(a)})),projects:goals.map(p=>({...englishRecord(p),kind:persistentEffort(p.options)?'persistent':'goal',live:liveState(this,p,holds),waiting:this.waiting(p),threadIds:goalThreads(p),runState:this.runs().find(r=>r.projectId===p.id&&activeStatuses.includes(r.status))?.status,nativeGoal:this.runs().find(r=>r.projectId===p.id&&r.wireProtocol===2)?.goal||null})),campaigns:this.store.list('campaigns').sort((a,b)=>b.priority-a.priority).map(englishRecord),runs:this.runs().slice(0,100).map(englishRecord),resets:this.store.list('resets').slice(-50).reverse().map(englishRecord),events:this.store.events().map(englishRecord),holds,profiles:Object.fromEntries([...new Set(accounts.flatMap(a=>a.instances).filter(i=>i.shared).map(i=>i.id))].map(id=>[id,{stay:this.profile(id).stay,next:accounts.find(a=>a.instances.some(i=>i.id===this.profile(id).use))?.id||null,using:accounts.find(a=>a.instances.some(i=>i.id===this.store.get('using',id)?.source))?.id||null}])),pauses:this.store.list('pauses'),usage:this.store.usageTotals(),hooks:this.gate.answered,t3Projects:(shell?.projects||[]).map(p=>({id:p.id,title:p.title,workspaceRoot:p.workspaceRoot})),t3Threads:(shell?.threads||[]).filter(listable).map(t=>({id:t.id,title:t.title,projectId:t.projectId,instanceId:t.modelSelection?.instanceId,model:t.modelSelection?.model,options:t.modelSelection?.options||[],runtimeMode:t.runtimeMode,updatedAt:t.updatedAt,busy:isBusy(t),needs:t.hasPendingApprovals?'Approval required':t.hasPendingUserInput?'Input required':null,goal:ownerOf(goals,t.id)?.name||null})),now:nowISO()};}
  // Why the active goal is not running.
  waiting(goal){
    if(goal.state!=='ready'||this.runs().some(r=>r.projectId===goal.id&&activeStatuses.includes(r.status)))return null;
    if(this.store.settings().mode!=='active')return {reason:'Automation is off.',automation:true};
    const mine=this.decisions.filter(d=>this.accounts().find(a=>a.id===d.accountId)?.instances.some(i=>goal.instanceIds.includes(i.id)));
    const first=mine.find(d=>d.shouldRun)||[...mine].sort((a,b)=>(Date.parse(a.nextAt)||Infinity)-(Date.parse(b.nextAt)||Infinity))[0];
    return first?{reason:first.reason,until:first.shouldRun?null:first.nextAt||null}:null;
  }
  validateModel(project){const drivers=new Set(project.instanceIds.map(id=>this.t3.accounts.flatMap(a=>a.instances).find(i=>i.id===id)?.driver).filter(Boolean));if(drivers.size>1)throw new Error('Choose instances from a single provider for each goal.');for(const id of project.instanceIds){const instance=this.t3.accounts.flatMap(a=>a.instances).find(i=>i.id===id);if(!instance)throw new Error('T3 account not found. Refresh your accounts.');if(instance.installed===false)throw new Error('Install and connect this provider in T3 first.');const model=instance.models.find(m=>m.id===project.model);if(!model)throw new Error(`Model unavailable for ${instance.name}.`);for(const choice of project.options){const d=model.options.find(d=>d.id===choice.id);if(!d||(d.type==='select'&&!d.options.some(o=>o.id===choice.value))||(d.type==='boolean'&&typeof choice.value!=='boolean'))throw new Error('Unsupported model option.');}}}
  async saveProject(input,id){if(!this.connected)throw new Error('Reconnect T3 before editing a project.');
    const linked=id?this.store.get('projects',id):null;
    // The conversation itself decides the rest of a goal started in T3.
    if(linked?.origin==='t3'){const {when,maxTurns,maxMinutes}=projectSchema.pick({when:true,maxTurns:true,maxMinutes:true}).parse({...linked,...input});return this.store.put('projects',{...linked,when,maxTurns,maxMinutes,updatedAt:nowISO()});}
    const data=projectSchema.parse(input);this.validateModel(data);const source=this.t3.shell.projects.find(p=>p.id===data.t3ProjectId);if(!source)throw new Error('T3 project not found.');const workspaceRoot=this.t3.validateFolder?await this.t3.validateFolder(source.workspaceRoot):await realpath(source.workspaceRoot);let repositoryRoot=workspaceRoot;if(!this.t3.remote)try{repositoryRoot=(await execute('git',['-C',workspaceRoot,'rev-parse','--show-toplevel'],{encoding:'utf8',windowsHide:true,timeout:5000})).stdout.trim();}catch{}
    const saved=id?this.store.get('projects',id):null;const old=saved?cleanGoal(saved):null;if(id&&!old)throw new Error('Project not found.');if(old&&this.runs().some(r=>r.projectId===id&&activeStatuses.includes(r.status)))throw new Error('Pause the project and wait for the current turn to finish before editing it.');if(data.existingThreadId){const thread=await this.t3.readThread(data.existingThreadId);if(thread.projectId!==source.id||!data.instanceIds.includes(thread.modelSelection?.instanceId))throw new Error('The conversation does not match the selected project or account.');const owner=ownerOf(this.store.list('projects').filter(p=>p.id!==id),thread.id);if(owner)throw new Error(`This conversation is already used by the goal « ${owner.name} ».`);if(thread.goal&&old?.existingThreadId!==thread.id)data.nativeObjectives={...old?.nativeObjectives,[thread.modelSelection.instanceId]:thread.goal.objective};}
    const record={...old,...data,id:id||randomUUID(),workspaceRoot,repositoryRoot,bindings:old?.bindings||{},state:old?.state||'paused',createdAt:old?.createdAt||nowISO(),updatedAt:nowISO()};this.store.put('projects',record);this.store.log('project',`${old?'Project updated':'Project created'} : ${record.name}`,{projectId:record.id});return record;}
  assertCampaignIdle(id){if(this.runs().some(r=>r.campaignId===id&&activeStatuses.includes(r.status)))throw new Error('Stop the current turn before editing or deleting this campaign.');}
  saveCampaign(input,id){if(id)this.assertCampaignIdle(id);const data=campaignSchema.parse(input);if(data.accountIds.some(id=>!this.accounts().some(a=>a.id===id)))throw new Error('Campaign account not found.');if(data.resetRule.mode!=='never'&&data.accountIds.some(id=>this.accounts().find(a=>a.id===id)?.capabilities?.resetCredits===false))throw new Error('One selected provider does not support reset credits.');if(data.projectIds.some(id=>!this.store.get('projects',id)))throw new Error('Campaign project not found.');const old=id?this.store.get('campaigns',id):null;if(id&&!old)throw new Error('Campaign not found.');const record={...old,...data,id:id||randomUUID(),status:old?.status==='completed'?'completed':data.enabled?'ready':'paused',consumedPoints:old?.consumedPoints||0,resetCount:old?.resetCount||0,createdAt:old?.createdAt||nowISO()};this.store.put('campaigns',record);this.store.log('campaign',`Campaign saved: ${record.name}`,{campaignId:record.id});return record;}
  setPolicy(id,data){if(!this.accounts().some(a=>a.id===id))throw new Error('Unknown account.');return this.store.put('policies',{id,...policySchema.parse({...this.policy(id),...data})});}
  async tick(){if(this.stopping)return;const settings=this.store.settings();if(Date.now()-this.lastAttempt>settings.pollSeconds*1000)await this.refresh().catch(()=>{});else if(this.connected)await this.refreshNear().catch(()=>{});if(this.connected){await this.t3.readShell();this.gate.prune();this.usage.track();await syncGoals(this);}await this.pollRuns();this.updateCampaigns();this.decisions=this.accounts().map(a=>this.decisionFor(a));if(!this.connected||settings.mode!=='active')return;
    if(this.runs().some(r=>activeStatuses.includes(r.status)))return;
    await this.processResets();
    this.decisions=this.accounts().map(a=>this.decisionFor(a));
    if(this.runs().some(r=>activeStatuses.includes(r.status)))return;
    const shell=await this.t3.readShell(),goal=this.activeGoal(),now=goal?.when==='now';
    // A shared profile keeps its account when this one can run: a change loses the cache.
    const kept=d=>now&&goal.instanceIds.some(id=>this.profile(id).stay&&this.store.get('using',id)&&this.accounts().find(a=>a.id===d.accountId)?.instances.some(i=>i.id===this.store.get('using',id).source));
    for(const decision of this.decisions.filter(d=>d.shouldRun).sort((a,b)=>kept(b)-kept(a)||(this.store.get('campaigns',b.campaignId)?.priority||0)-(this.store.get('campaigns',a.campaignId)?.priority||0)||Date.parse(a.deadline)-Date.parse(b.deadline))){
      const account=this.t3.accounts.find(a=>a.id===decision.accountId);const ids=account.instances.map(i=>i.id);
      if(!now&&shell.threads.some(t=>(this.t3.remote||ids.includes(t.modelSelection?.instanceId))&&isBusy(t))){decision.reason='A T3 conversation is using this account; manual work takes priority.';continue;}
      const campaign=decision.campaignId?this.store.get('campaigns',decision.campaignId):null;
      const projects=this.store.list('projects').filter(p=>p.state==='ready'&&p.instanceIds.some(id=>ids.includes(id))&&(!campaign?.projectIds.length||campaign.projectIds.includes(p.id))&&(!p.nextEligibleAt||Date.parse(p.nextEligibleAt)<=Date.now())&&(!p.maxTurns||(p.turns||0)<p.maxTurns));
      let launched=false;for(const project of projects){if(shell.threads.some(t=>goalThreads(project).includes(t.id)&&isBusy(t)))continue;const busyRepo=shell.threads.some(t=>isBusy(t)&&shell.projects.some(p=>p.id===t.projectId&&overlappingWorkspace(p.workspaceRoot,project.repositoryRoot)));if(busyRepo)continue;await this.launch(project,account,campaign);launched=true;break;}
      if(launched)break;decision.reason='No eligible goals: create a goal or resume a paused one.';
    }
  }
  async launch(project,account,campaign,{single=false}={}){
    if(this.t3.compatibility?.protocol===2)return launchV2.call(this,project,account,campaign,{single});
    this.validateModel(project);const instance=account.instances.find(i=>project.instanceIds.includes(i.id));if(!instance)throw new Error('Account not allowed for this goal.');
    let threadId=project.bindings?.[instance.id]||project.existingThreadId||null,thread=null;
    if(threadId){thread=await this.t3.readThread(threadId);if(isBusy(thread)||thread.archivedAt)throw new Error('Conversation is busy or archived.');if(thread.modelSelection?.instanceId!==instance.id)throw new Error('The conversation account has changed.');const previous=project.lastSentMessages?.[instance.id];if(previous&&thread.messages.filter(m=>m.role==='user').at(-1)?.id!==previous){project.state='paused';project.reason='A human message was added since the last turn.';this.store.put('projects',project);throw new Error(project.reason);}}
    const modelSelection={instanceId:instance.id,model:project.model,options:project.options};
    threadId ||= randomUUID();const startedAt=nowISO(),run={id:randomUUID(),projectId:project.id,projectName:project.name,accountId:account.id,instanceId:instance.id,campaignId:campaign?.id||null,threadId,messageId:randomUUID(),commandId:randomUUID(),createCommandId:randomUUID(),status:'prepared',startedAt,baselineUserIds:(thread?.messages||[]).filter(m=>m.role==='user').map(m=>m.id),single,model:project.model,maxMinutes:project.maxMinutes};
    weeklyKeep(run,account,this.policy(account.id));
    const text=`[Quotaburn — persistent goal]\n${project.goal}\n\n${(project.turns||0)>0?'Continue the existing objective.':'Start with the next concrete step toward this goal.'}\n\nFollow the repository instructions (AGENTS.md and CLAUDE.md when applicable) and the selected permissions. End each step with a short summary and the next useful action. If the goal is complete, end with [QP_COMPLETE]. If human input is needed or no useful progress is possible, end with [QP_BLOCKED] and explain why. Do not invent work just to consume quota.`;
    run.command={type:'thread.turn.start',commandId:run.commandId,threadId,message:{messageId:run.messageId,role:'user',text,attachments:[]},modelSelection,runtimeMode:project.runtimeMode,interactionMode:'default',createdAt:startedAt};
    this.store.put('runs',run);project.bindings={...project.bindings,[instance.id]:threadId};project.lastSentMessages={...project.lastSentMessages,[instance.id]:run.messageId};this.store.put('projects',project);
    try{if(!thread)await this.t3.dispatch({type:'thread.create',commandId:run.createCommandId,threadId,projectId:project.t3ProjectId,title:`QP · ${project.name}`,modelSelection,runtimeMode:project.runtimeMode,interactionMode:'default',branch:null,worktreePath:null,createdAt:startedAt});await this.t3.dispatch(run.command);run.status='running';this.store.put('runs',run);project.lastRunAt=startedAt;this.store.put('projects',project);this.store.log('launch',`Turn started: ${project.name}`,{runId:run.id,threadId});}
    catch(e){run.status='unknown';run.error='Submission uncertain: check the conversation before retrying.';this.store.put('runs',run);this.store.log('uncertain',run.error,{runId:run.id},'error');throw e;}
    return run;
  }
  async pollRuns(){for(const run of this.runs().filter(r=>activeStatuses.includes(r.status))){if(run.wireProtocol===2){await pollNativeRun.call(this,run);continue;}let thread;try{thread=await this.t3.readThread(run.threadId);}catch(e){if(e.status===404&&Date.now()-Date.parse(run.startedAt)>30000){run.status='unknown';run.error='Conversation not found. Check again before retrying.';this.store.put('runs',run);}continue;}const project=this.store.get('projects',run.projectId);if(!project)continue;
      if(userIntervened(thread,run)){run.status='handed-off';run.endedAt=nowISO();project.state='paused';project.reason='Human intervention in T3.';this.store.put('runs',run);this.store.put('projects',project);this.store.log('human','Control handed back to the user in T3.',{runId:run.id});continue;}
      const ownMessage=thread.messages.find(m=>m.id===run.messageId);if(!ownMessage){if(Date.now()-Date.parse(run.startedAt)>30000){run.status='unknown';this.store.put('runs',run);}continue;}
      run.turnId=ownMessage.turnId||thread.latestTurn?.turnId||run.turnId;
      const shellThread=this.t3.shell?.threads.find(t=>t.id===thread.id);
      if(isBusy(thread)){
        run.status=shellThread?.hasPendingApprovals?'waiting-approval':shellThread?.hasPendingUserInput?'waiting-input':run.status==='interrupting'?'interrupting':'running';
        const a=this.accounts().find(a=>a.id===run.accountId),c=run.campaignId?this.store.get('campaigns',run.campaignId):null;const decision=a?plan(a,this.policy(a.id),c):null;
        const expired=run.maxMinutes>0&&Date.now()-Date.parse(run.startedAt)>run.maxMinutes*60000;
        const stale=!a||Date.now()-Date.parse(a.checkedAt)>readingMaxAge(a,300000);
        const reserveWeekly=a?.weekly?weeklyKeep(run,a,this.policy(a.id)):this.policy(run.accountId).weeklyReserve,reserveSession=this.policy(run.accountId).sessionReserve;const hard=!!a&&(extraQuotaBlock(a,{weeklyReserve:reserveWeekly,sessionReserve:reserveSession})||a.unavailable||!a.weekly||!a.session||100-a.weekly.usedPercent<=reserveWeekly||sessionSpent(a.session,reserveSession)||c?.status==='completed'||(campaignEnd(c)&&Date.parse(campaignEnd(c))<=Date.now())||(c?.maxPoints!=null&&(c.consumedPoints||0)>=c.maxPoints));
        if(run.status!=='interrupting'&&(expired||stale||hard)){await this.t3.interrupt(run.threadId,run.turnId);run.status='interrupting';run.stopReason=expired?'Maximum turn duration reached.':stale?'Quotas have been unavailable for too long.':c?.reason||decision?.reason||'Usage limit reached.';if(expired){project.state='paused';project.reason=run.stopReason;this.store.put('projects',project);}}
        this.store.put('runs',run);continue;
      }
      if(!thread.latestTurn||thread.latestTurn.turnId!==run.turnId)continue;
      const state=thread.latestTurn.state;if(state==='running')continue;
      const output=thread.messages.filter(m=>m.role==='assistant'&&m.turnId===run.turnId).map(m=>m.text).join('\n').trim();
      run.status=state==='completed'?'completed':state==='interrupted'?'interrupted':'error';run.output=output.slice(-6000);run.endedAt=nowISO();run.error=thread.session?.lastError||run.error||null;
      project.turns=(project.turns||0)+1;project.nextEligibleAt=new Date(Date.now()+RUN_RETRY_DELAY_MS).toISOString();
      const result=progressResult(output,project.recentOutputs||[]);project.recentOutputs=[...(project.recentOutputs||[]),output.replace(/\s+/g,' ').trim()].slice(-3);
      if(state==='error'){project.state='blocked';project.reason=run.error||'The last turn failed.';}
      else if(state==='interrupted'&&!run.stopReason){project.state='paused';project.reason='Turn interrupted in T3.';}
      else if(result==='blocked'||result==='empty'||result==='repeated'){project.state='blocked';project.reason=result==='blocked'?'The agent is waiting for human input.':result==='repeated'?'Three identical summaries: check progress.':'No usable summary.';}
      else if(result==='complete'||run.single||(project.maxTurns&&project.turns>=project.maxTurns)){project.state='completed';project.reason=result==='complete'?'Goal completed.':'Turn limit reached or single-turn test completed.';}
      this.store.put('runs',run);this.store.put('projects',project);this.store.log('turn',`Turn ${run.status}: ${project.name}`,{runId:run.id,projectId:project.id});
    }}
  async stopAll(){this.store.put('settings',{...this.store.settings(),mode:'paused'});for(const run of this.runs().filter(r=>activeStatuses.includes(r.status))){if(run.wireProtocol===2){const nativeThread=await this.t3.readThread(run.threadId).catch(()=>null);if(nativeThread&&(isBusy(nativeThread)||nativeThread.goal?.status==='active'&&nativeThread.latestRunId)&&!userIntervened(nativeThread,run))await stopNativeRun.call(this,run,'Immediate stop requested.');continue;}const thread=await this.t3.readThread(run.threadId).catch(()=>null);if(thread&&isBusy(thread)&&!userIntervened(thread,run)){await this.t3.interrupt(run.threadId,run.turnId||thread.session?.activeTurnId);run.status='interrupting';run.stopReason='Immediate stop requested.';this.store.put('runs',run);}}this.store.log('stop','Global stop requested; only managed conversations are interrupted.');}
  deleteProject(id){if(this.runs().some(r=>r.projectId===id&&activeStatuses.includes(r.status)))throw new Error('Stop the current turn before deleting this goal.');const goal=this.store.get('projects',id);if(goal)forgetGoal(this,goal);}
  async projectAction(id,action){
    const p=this.store.get('projects',id);if(!p)throw new Error('Project not found.');
    if(action==='pause'){
      if(p.state==='completed'&&!this.runs().some(r=>r.projectId===id&&activeStatuses.includes(r.status)))return;
      p.state='paused';p.reason='Pause requested.';this.store.put('projects',p);
      for(const run of this.runs().filter(r=>r.projectId===id&&activeStatuses.includes(r.status))){
        if(run.inactiveGoal){delete run.inactiveGoal;this.store.put('runs',run);}
        const thread=await this.t3.readThread(run.threadId);
        if(userIntervened(thread,run))continue;
        if(run.wireProtocol===2){
          if(isBusy(thread)||thread.goal?.status==='active'&&thread.latestRunId)await stopNativeRun.call(this,run,'Goal paused.');
        }else if(isBusy(thread)){
          await this.t3.interrupt(run.threadId,run.turnId||thread.session?.activeTurnId);
          this.store.put('runs',{...run,status:'interrupting',stopReason:'Goal paused.'});
        }
      }
    }else if(action==='resume'){
      if(this.runs().some(r=>r.projectId===id&&r.status==='unknown'))throw new Error('Resolve the uncertain submission in the activity log first.');
      // Persist the old selection's pause before Stop. A failed Stop must never
      // leave two active goals or allow the new one to launch beside the old run.
      const otherRunning=new Set(this.runs().filter(r=>r.projectId!==id&&activeStatuses.includes(r.status)).map(r=>r.projectId));
      for(const other of this.store.list('projects').filter(g=>g.id!==id&&(g.state==='ready'||otherRunning.has(g.id))))await this.projectAction(other.id,'pause');
      p.state='ready';p.reason=null;p.recentOutputs=[];p.nextEligibleAt=null;p.lastSentMessages={};
      if(p.maxTurns&&p.turns>=p.maxTurns)p.turns=0;
    }else throw new Error('Unknown action.');
    this.store.put('projects',p);this.store.log('project',`${p.name} : ${action==='pause'?'paused':'activated'}.`);
  }
  async resolveRun(id){const r=this.store.get('runs',id);if(!r||r.status!=='unknown')throw new Error('No uncertain submission to resolve.');const t=await this.t3.readThread(r.threadId).catch(e=>{if(e.status===404)return null;throw e;});if(t?.messages.some(m=>m.id===r.messageId)){await this.pollRuns();return;}if(isBusy(t))throw new Error('The conversation is running; retry is not allowed.');r.status='cancelled';r.endedAt=nowISO();r.error='Submission not found; cancellation confirmed after checking T3.';this.store.put('runs',r);this.store.log('reconcile',r.error,{runId:id});}
  async readCredits(id){const a=this.t3.accounts.find(a=>a.id===id);if(!a)throw new Error('Reconnect this account in T3.');if(a.capabilities?.resetCredits===false)throw new Error('Reset credits are not supported for this provider.');const instance=a.instances.find(i=>i.resetAllowed!==false)||a.instances[0];const details=driverOf(a)==='claudeAgent'?await this.claude(instance,c=>c.read()):creditsView(await this.codex(instance,c=>c.read()));const view={id,...details,checkedAt:nowISO()};this.store.put('credits',view);return view;}
  async consumeCredit(accountId,creditId,{intentId=null,campaignId=null}={}){
    if(this.store.settings().mode!=='active')throw new Error('Enable the pilot before applying a reset.');
    const a=this.t3.accounts.find(a=>a.id===accountId);if(!a)throw new Error('Account not found.');if(a.capabilities?.resetCredits===false)throw new Error('Reset credits are not supported for this provider.');let intent=intentId?this.store.get('resets',intentId):null;
    if(intentId&&(!intent||intent.accountId!==accountId))throw new Error('Reset intent not found.');
    if(intent?.status==='completed')return intent;
    if(!intent){if(this.store.list('resets').some(r=>r.accountId===accountId&&r.status==='unknown'))throw new Error('A reset result is uncertain. Retry the same operation before creating another.');const credits=await this.readCredits(accountId);if(!credits.credits?.some(c=>c.id===creditId&&c.status==='available'&&(!c.expiresAt||Date.parse(c.expiresAt)>Date.now())))throw new Error('This credit is no longer available.');intent={id:randomUUID(),idempotencyKey:randomUUID(),accountId,creditId,campaignId,status:'prepared',createdAt:nowISO()};this.store.put('resets',intent);}
    try{const adapter=driverOf(a)==='claudeAgent'?this.claude:this.codex;const instance=a.instances.find(i=>i.resetAllowed!==false)||a.instances[0];const result=await adapter(instance,c=>c.consume(intent.creditId,intent.idempotencyKey));intent.outcome=result.outcome;intent.status=['reset','alreadyRedeemed'].includes(result.outcome)?'completed':'declined';intent.endedAt=nowISO();this.store.put('resets',intent);if(intent.status==='completed'&&intent.campaignId){const campaign=this.store.get('campaigns',intent.campaignId);campaign.resetCount=(campaign.resetCount||0)+1;this.store.put('campaigns',campaign);}this.store.log('reset',`Reset : ${result.outcome}.`,{resetId:intent.id});await this.refresh().catch(()=>{});await this.readCredits(accountId).catch(()=>{});return intent;}
    catch(e){intent.status='unknown';intent.error='Reset result uncertain: retry the same intent.';this.store.put('resets',intent);this.store.log('reset',intent.error,{resetId:intent.id},'error');throw e;}
  }
  async processResets(){for(const c of this.store.list('campaigns').filter(c=>c.enabled&&c.status!=='paused'&&c.status!=='completed'&&campaignStarted(c)&&(!campaignEnd(c)||Date.parse(campaignEnd(c))>Date.now())&&c.resetRule?.mode!=='never'&&(c.resetCount||0)<c.resetRule.maxResets)){for(const id of c.accountIds){const a=this.t3.accounts.find(a=>a.id===id);if(!a?.weekly||a.capabilities?.resetCredits===false||Date.now()-Date.parse(a.checkedAt)>180000||this.policy(id).paused||100-a.weekly.usedPercent>c.resetRule.weeklyRemainingAtMost)continue;if(this.store.list('resets').some(r=>r.accountId===id&&['prepared','unknown'].includes(r.status)))continue;
        if(c.resetRule.mode==='scheduled'&&Date.parse(c.resetRule.at)>Date.now())continue;
        const credits=await this.readCredits(id);if(credits.availableCount<=c.resetRule.keepCredits)continue;const candidates=(credits.credits||[]).filter(x=>x.status==='available'&&(!x.expiresAt||Date.parse(x.expiresAt)>Date.now())).sort((a,b)=>Date.parse(a.expiresAt||'9999-01-01')-Date.parse(b.expiresAt||'9999-01-01'));
        const credit=candidates.find(x=>c.resetRule.mode==='scheduled'||(x.expiresAt&&Date.parse(x.expiresAt)-Date.now()<=c.resetRule.beforeExpiryHours*3600000));if(credit){await this.consumeCredit(id,credit.id,{campaignId:c.id});return;}
      }}}
  // A container restarts for an update or with its server: automation comes back as
  // it was. Elsewhere the user stopped Quotaburn, and automation stays paused.
  async shutdown({restarts=process.env.QP_WATCHDOG_MODE==='external'}={}){this.stopping=true;await this.chain;const {mode}=this.store.settings();await this.stopAll();this.usage.flush();if(restarts&&mode==='active')this.store.put('settings',{...this.store.settings(),mode});await this.t3.close();}
}
