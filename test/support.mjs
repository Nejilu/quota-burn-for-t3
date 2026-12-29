import {Store} from '../server/store.mjs';
import {Engine} from '../server/engine.mjs';
import {normalizeV2Projection} from '../server/t3-compat.mjs';

// Simulated T3: no provider, credential or network is used.
export function fixture(driver='codex'){
  const store=new Store(':memory:'),now=()=>new Date().toISOString();
  const a={id:'a',name:'A',driver,authStatus:'authenticated',checkedAt:now(),session:{usedPercent:0,resetsAt:new Date(Date.now()+18000000).toISOString(),windowDurationMins:300},weekly:{usedPercent:0,resetsAt:new Date(Date.now()+604800000).toISOString()},instances:[{id:'i',driver,nativeGoals:true,models:[{id:'m',options:[]}]}]};
  const p={id:'p',name:'Goal',goal:'Complete the useful work',t3ProjectId:'repo',repositoryRoot:'/repo',instanceIds:['i'],model:'m',options:[],runtimeMode:'approval-required',state:'ready',priority:50,maxTurns:0,maxMinutes:30,cooldownSeconds:10};
  const commands=[],threads=new Map();let fail=false,stopFail=false,seq=0;
  const t3={accounts:[a],compatibility:{protocol:2,nativeGoals:true},rawConfig:{settings:{autoResumeLimitedThreads:false}},shell:{projects:[{id:'repo',workspaceRoot:'/repo'}],threads:[]},
    publicAccounts(){return this.accounts;},async connect(){return{};},async close(){},async readShell(){return this.shell;},async protectProject(){},
    async readThread(id){if(!threads.has(id))throw Error('Missing thread');return normalizeV2Projection(threads.get(id));},
    async dispatch(c){commands.push(c);if(c.type==='thread.create')threads.set(c.threadId,{thread:{id:c.threadId,projectId:c.projectId,modelSelection:c.modelSelection,activeProviderThreadId:'pt'},runs:[],messages:[],nodes:[],providerThreads:[{id:'pt',goal:null,nativeThreadRef:{driver,nativeId:'session-'+c.threadId,strength:'strong'}}],turnItems:[],providerTurns:[],runtimeRequests:[]});
      if(c.type==='message.dispatch'){const t=threads.get(c.threadId),id='r'+(++seq),root='root'+seq;
        t.messages.push({id:c.messageId,role:'user',createdBy:'user',runId:id,text:c.text,createdAt:now()});t.runs.push({id,ordinal:seq,userMessageId:c.messageId,rootNodeId:root,status:'running'});
        if(c.text.startsWith('/goal ')&&c.text!=='/goal resume')t.providerThreads[0].goal={objective:c.text.slice(6),status:'active'};
        if(c.text==='/goal resume')t.providerThreads[0].goal.status='active';
        t.providerTurns.push({id:'turn'+seq,nodeId:root,status:'running',nativeTurnRef:{nativeId:'native'+seq},startedAt:now()});
        if(fail)throw Error('Lost response after acceptance');}
      return{};},
    async interrupt(id,runId,options){commands.push({type:'run.interrupt',runId,...options});if(stopFail)throw Error('Stop acknowledgement lost');const t=threads.get(id);t.runs.at(-1).status='interrupted';if(driver==='codex'&&t.providerThreads[0].goal)t.providerThreads[0].goal.status='paused';if(driver==='antigravity')t.providerThreads[0].goal=null;}
  };
  store.put('projects',p);store.put('settings',{id:'global',mode:'active',pollSeconds:60});
  const engine=new Engine(store,t3);engine.connected=true;engine.lastAttempt=Date.now();
  return{store,a,p,t3,commands,threads,engine,async launch(options){return engine.launch(store.get('projects','p'),a,null,options);},get detail(){return [...threads.values()].at(-1);},phase(){const t=this.detail;t.providerTurns.at(-1).status='completed';t.providerTurns.push({id:'phase'+t.providerTurns.length,nodeId:t.runs.at(-1).rootNodeId,status:'running',nativeTurnRef:{nativeId:'next'},startedAt:now()});},complete(){this.detail.runs.at(-1).status='completed';this.detail.providerThreads[0].goal.status='complete';},failAccept(){fail=true;},failStop(value=true){stopFail=value;},close(){store.close();}};
}
