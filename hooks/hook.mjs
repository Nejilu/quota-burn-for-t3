#!/usr/bin/env node
// Runs before an agent's next step. Asks Quotaburn whether to wait.
// Sends the conversation identifier and, for a shared profile, the account in use
// with its quota. Never sends prompts, tool arguments or transcripts. The agent
// continues when Quotaburn cannot be reached.
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { dirname,join,resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const POLL_MS=3000,CHECKING_MS=200,FIRST_TIMEOUT_MS=3000,TIMEOUT_MS=10000;
// If Quotaburn disappears during a hold, continue after the known reset.
const LOST_MS=1800000,AFTER_RESET_MS=600000;

// A Codex profile shared by several accounts runs behind relay.mjs, which knows the
// account in use and can change it.
export function askRelay(address,message={},timeout=message.use?45000:2000) {
  return new Promise((resolve,reject)=>{
    let text='';const socket=connect(address);socket.setEncoding('utf8');
    const timer=setTimeout(()=>socket.destroy(Error('Relay timeout')),timeout);
    socket.on('connect',()=>socket.write(JSON.stringify(message)+'\n'));
    socket.on('data',chunk=>{text+=chunk;});socket.on('error',error=>{clearTimeout(timer);reject(error);});
    socket.on('close',()=>{clearTimeout(timer);try{resolve(JSON.parse(text));}catch(error){reject(error);}});
  });
}

export async function runHook(provider,input,config,{fetcher=fetch,sleep=ms=>new Promise(r=>setTimeout(r,ms)),now=Date.now,relay=provider==='codex'?process.env.QUOTA_BURN_RELAY:'',ask=askRelay}={}) {
  const url=new URL('/hooks/gate',config.url);
  const session=provider==='antigravity'?input.conversationId:input.session_id;
  const root=provider==='antigravity'?input.rootConversationId:undefined;
  if(typeof session!=='string'||!session)return 'skipped';
  const id=randomUUID();
  let held=false,until=null,lostAt=null,failed,switches=0;
  for(;;){
    try{
      const state=relay?await ask(relay).catch(()=>null):null,account=state?.account;
      const body=JSON.stringify({provider,session,root,id,account,failed,limits:state?.limits});
      const response=await fetcher(url,{method:'POST',redirect:'error',body,signal:AbortSignal.timeout(held?TIMEOUT_MS:FIRST_TIMEOUT_MS),
        headers:{'Content-Type':'application/json',Authorization:`Bearer ${config.token}`}});
      if(!response.ok)throw Error('Unavailable');
      const result=await response.json();
      if(result.hold!==true)return held?'resumed':'allowed';
      // Close to a limit, Quotaburn reads the quota again first. This is not a hold.
      if(result.checking===true&&!held){await sleep(CHECKING_MS);continue;}
      held=true;lostAt=null;until=Number.isFinite(Date.parse(result.until))?Date.parse(result.until):null;failed=undefined;
      if(account&&result.account){
        const change=await ask(relay,{use:result.account}).catch(()=>null);
        if(change?.account===result.account){if(++switches<3)continue;}else failed=result.account;
      }
    }catch{
      if(!held)return 'unreachable';
      lostAt??=now();
      if(now()-lostAt>LOST_MS&&(until===null||now()-until>AFTER_RESET_MS))return 'released';
    }
    await sleep(POLL_MS);
  }
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const provider=process.argv[2];
  try{
    const config=JSON.parse(await readFile(join(dirname(fileURLToPath(import.meta.url)),'hook.json'),'utf8'));
    let text='';for await(const chunk of process.stdin)text+=chunk;
    await runHook(provider,JSON.parse(text),config);
  }catch{/* A hook never adds text to the conversation, even on failure. */}
  // Antigravity requires a JSON answer. An empty one keeps its normal permissions.
  if(provider==='antigravity')process.stdout.write('{}\n');
}
