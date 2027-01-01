#!/usr/bin/env node
// Runs Codex for one T3 profile that several ChatGPT accounts share. T3 uses this
// file as the profile's Codex binary. Between two model requests, the Quotaburn
// hook can ask it to change account: the running turn continues.
//
// QUOTA_BURN_ACCOUNTS  T3 profile and Codex home of each account, for example
//                      codex=/home/me/.codex,second=/home/me/.codex-second
// QUOTA_BURN_CODEX     Codex binary, `codex` by default
import { spawn } from 'node:child_process';
import { chmod,mkdir,readFile,readdir,rename,rm,writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { basename,dirname,join,resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SYNC_MS=20000,RELOAD_MS=30000,PREFIX='quota-burn-relay-';

export function parseAccounts(text='') {
  const accounts=text.split(',').map(part=>part.trim()).filter(Boolean).map(part=>{
    const i=part.indexOf('='),id=part.slice(0,i).trim(),home=part.slice(i+1).trim();
    if(i<1||!/^[\w.:-]{1,200}$/.test(id)||!home)throw Error('QUOTA_BURN_ACCOUNTS: use profile=codex-home, separated by commas.');
    return {id,home:resolve(home)};
  });
  if(accounts.length<2||new Set(accounts.map(a=>a.id)).size<accounts.length)throw Error('QUOTA_BURN_ACCOUNTS: list at least two different accounts.');
  return accounts;
}
const claims=token=>{try{return JSON.parse(Buffer.from(token.split('.')[1],'base64url'));}catch{return {};}};

// The account's own home stays the only place that renews its sign-in. This profile
// gets the current access token, without the refresh token.
export async function readLogin(account) {
  let tokens;try{tokens=JSON.parse(await readFile(join(account.home,'auth.json'),'utf8')).tokens;}catch{/* Reported below. */}
  if(!tokens?.access_token||!tokens.account_id)throw Error(`Sign in to the ${account.id} profile in T3 first.`);
  return {token:tokens.access_token,email:claims(tokens.id_token).email||null,
    text:JSON.stringify({auth_mode:'chatgpt',OPENAI_API_KEY:null,tokens:{id_token:tokens.id_token,access_token:tokens.access_token,refresh_token:'',account_id:tokens.account_id},last_refresh:new Date().toISOString()})};
}
async function writePrivate(file,text) {
  const temp=`${file}.${process.pid}.tmp`;
  await writeFile(temp,text,{mode:0o600});await chmod(temp,0o600);
  // On Windows, another process reading the file blocks the change for a moment.
  for(let tries=0;;tries++)try{await rename(temp,file);return;}
  catch(error){if(tries===20||!['EPERM','EACCES','EBUSY'].includes(error.code)){await rm(temp,{force:true});throw error;}await new Promise(r=>setTimeout(r,50));}
}

export class Relay {
  constructor({accounts,home,dir}) {
    if(accounts.some(a=>resolve(a.home)===resolve(home)))throw Error('The shared profile needs its own Codex home.');
    Object.assign(this,{accounts,home:resolve(home),dir,active:null,limits:null,left:null,changing:false,token:null,email:null,child:null,ready:false,grace:5000,sequence:0,pending:new Map(),chain:Promise.resolve()});
    this.state=join(dir,`${basename(this.home)}.json`);
    this.address=process.platform==='win32'?`\\\\.\\pipe\\quota-burn-${process.pid}-${Date.now()}`:join(dir,`${process.pid}.sock`);
  }
  account(id){const account=this.accounts.find(a=>a.id===id);if(!account)throw Error('Unknown account.');return account;}
  // T3 also starts short-lived Codex processes for this profile. The state is written
  // first and an up-to-date copy is left alone, so they never undo a change.
  async write(id) {
    const login=await readLogin(this.account(id)),file=join(this.home,'auth.json');
    await writePrivate(this.state,JSON.stringify({active:id})+'\n');
    let current;try{current=JSON.parse(await readFile(file,'utf8')).tokens?.access_token;}catch{/* First start. */}
    if(current!==login.token)await writePrivate(file,login.text);
    this.token=login.token;return login;
  }
  // Start with the account used last. Another one serves when its sign-in is missing.
  async prepare() {
    await mkdir(this.dir,{recursive:true,mode:0o700});await mkdir(this.home,{recursive:true,mode:0o700});
    let saved;try{saved=JSON.parse(await readFile(this.state,'utf8')).active;}catch{/* First start. */}
    let failure;
    for(const {id} of [...this.accounts].sort((a,b)=>(b.id===saved)-(a.id===saved)))try{this.email=(await this.write(id)).email;this.active=id;return;}catch(error){failure??=error;}
    throw failure;
  }

  // T3 talks to Codex through this process. Only whole lines are forwarded, so that
  // the relay can add its own requests between two of them.
  attach(child,input,output) {
    this.child=child;
    const lines=(stream,each)=>{let rest=[];stream.on('data',chunk=>{let from=0,i;while((i=chunk.indexOf(10,from))>=0){each(Buffer.concat([...rest,chunk.subarray(from,i+1)]));rest=[];from=i+1;}if(from<chunk.length)rest.push(chunk.subarray(from));});};
    const forward=(source,target,data)=>{if(target.write(data)||source.isPaused())return;source.pause();target.once('drain',()=>source.resume());};
    lines(input,line=>{
      if(line.includes('"initialized"')&&this.parse(line)?.method==='initialized')this.ready=true;
      // Signing in or out here would only change the copy. The accounts' own profiles do it.
      if(line.includes('"account/log')){const message=this.parse(line);
        if(['account/login/start','account/logout'].includes(message?.method)&&message.id!==undefined){output.write(JSON.stringify({id:message.id,error:{code:-32600,message:'Several accounts share this profile. Sign in or out in their own profiles.'}})+'\n');return;}}
      forward(input,child.stdin,line);
    });
    lines(child.stdout,line=>{
      if(line.includes(PREFIX)){const message=this.parse(line),waiting=message&&this.pending.get(message.id);
        if(waiting){this.pending.delete(message.id);message.error?waiting.reject(Error('Codex refused the request.')):waiting.resolve(message.result);return;}
        if(typeof message?.id==='string'&&message.id.startsWith(PREFIX))return;}
      if(line.includes('"account/rateLimits/updated"'))this.observe(this.parse(line)?.params?.rateLimits);
      forward(child.stdout,output,line);
    });
    input.on('end',()=>child.stdin.end());child.stdin.on('error',()=>{});
    child.on('close',()=>{for(const {reject} of this.pending.values())reject(Error('Codex stopped.'));this.pending.clear();});
  }
  // Codex reports the quota after each request, without naming the account. Ignore a
  // late report of the account just left: its reset dates give it away.
  observe(limits) {
    if(!limits||this.changing||limits.limitId&&limits.limitId!=='codex'||!limits.primary&&!limits.secondary)return;
    const same=key=>Math.abs((limits[key]?.resetsAt||0)-(this.left[key]?.resetsAt||0))<=2;
    if(this.left&&same('primary')&&same('secondary'))return;
    this.limits={account:this.active,checkedAt:new Date().toISOString(),primary:limits.primary||null,secondary:limits.secondary||null};
  }
  parse(line){try{return JSON.parse(line);}catch{return null;}}
  request(method,params,timeout=RELOAD_MS) {
    const id=PREFIX+(++this.sequence);
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{this.pending.delete(id);reject(Error('Codex did not answer.'));},timeout);
      const done=action=>value=>{clearTimeout(timer);action(value);};
      this.pending.set(id,{resolve:done(resolve),reject:done(reject)});
      this.child.stdin.write(JSON.stringify({id,method,params})+'\n');
    });
  }
  // Codex keeps the sign-in in memory. Reading its app list again reloads auth.json.
  async reload(email) {
    if(!this.ready)throw Error('Codex is still starting.');
    let listedAt=null;this.request('app/list',{forceRefetch:true}).catch(()=>{}).then(()=>{listedAt=Date.now();});
    // The list itself can be slow, and Codex refuses other requests for a moment while
    // it changes account. The new one is active as soon as Codex reports it.
    // With the same address on both sides, only the list tells that it was reloaded.
    const changed=email&&email!==this.email;
    for(const end=Date.now()+RELOAD_MS;;await new Promise(r=>setTimeout(r,150))){
      const current=await this.request('account/read',{refreshToken:false}).then(r=>r.account?.email||null,()=>null);
      if(current&&(!email||current===email)&&(changed||listedAt)){this.email=email;return;}
      if(Date.now()>end||listedAt&&Date.now()-listedAt>this.grace)throw Error('Codex kept the previous account.');
    }
  }
  serial(action){const next=this.chain.then(action);this.chain=next.catch(()=>{});return next;}
  use(id) {
    return this.serial(async()=>{
      this.account(id);if(id===this.active)return;
      const previous=this.active;this.changing=true;
      try{const login=await this.write(id);await this.reload(login.email);this.active=id;this.left=this.limits;this.limits=null;}
      catch(error){const login=await this.write(previous);await this.reload(login.email).catch(()=>{});throw error;}
      finally{this.changing=false;}
    });
  }
  // Follow the account's own home when Codex renews the sign-in there.
  sync(){return this.serial(async()=>{const login=await readLogin(this.account(this.active));if(login.token===this.token||!this.ready)return;await this.write(this.active);await this.reload(login.email);}).catch(()=>{});}

  async listen() {
    if(process.platform!=='win32')for(const name of await readdir(this.dir)){
      const pid=/^(\d+)\.sock$/.exec(name)?.[1];if(!pid)continue;
      try{process.kill(+pid,0);if(+pid!==process.pid)continue;}catch(error){if(error.code!=='ESRCH')continue;}
      await rm(join(this.dir,name),{force:true});
    }
    this.server=createServer(socket=>{
      let text='';socket.setEncoding('utf8');socket.on('error',()=>{});
      socket.on('data',async chunk=>{
        text+=chunk;if(text.length>2000){socket.destroy();return;}
        if(!text.includes('\n'))return;const line=text;text='';
        let reply;try{const {use}=JSON.parse(line);if(use!==undefined)await this.use(use);reply={account:this.active,...(this.limits?{limits:this.limits}:{})};}catch(error){reply={account:this.active,error:error.message};}
        socket.end(JSON.stringify(reply)+'\n');
      });
    });
    await new Promise((resolve,reject)=>{this.server.once('error',reject);this.server.listen(this.address,resolve);});
    if(process.platform!=='win32')await chmod(this.address,0o600);
    this.timer=setInterval(()=>this.sync(),SYNC_MS);this.timer.unref();
  }
  async close(){clearInterval(this.timer);await new Promise(r=>this.server?this.server.close(r):r());if(process.platform!=='win32')await rm(this.address,{force:true});}
}

async function main() {
  const args=process.argv.slice(2),codex=process.env.QUOTA_BURN_CODEX||'codex';
  const relay=new Relay({accounts:parseAccounts(process.env.QUOTA_BURN_ACCOUNTS),home:process.env.CODEX_HOME||join(homedir(),'.codex'),dir:join(dirname(fileURLToPath(import.meta.url)),'relay')});
  await relay.prepare();
  const serves=args.includes('app-server');if(serves)await relay.listen();
  // T3 keeps a status check open for a minute while its process group has another process.
  // Codex gets its own group, and stops with this process: its input closes.
  const group=serves&&process.platform!=='win32';
  const child=spawn(codex,args,{detached:group,stdio:serves?['pipe','pipe','inherit']:'inherit',env:{...process.env,...(serves?{QUOTA_BURN_RELAY:relay.address}:{})}});
  if(serves)relay.attach(child,process.stdin,process.stdout);
  for(const signal of ['SIGINT','SIGTERM','SIGHUP'])process.on(signal,()=>{try{group?process.kill(-child.pid,signal):child.kill(signal);}catch{/* Already stopped. */}});
  const code=await new Promise(done=>{child.on('error',()=>{console.error('Quotaburn: could not start Codex.');done(1);});child.on('close',(value,signal)=>done(value??(signal?1:0)));});
  await relay.close();
  process.stdout.write('',()=>process.exit(code));
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(error=>{console.error(`Quotaburn: ${error.message}`);process.exit(1);});
