#!/usr/bin/env node
// Adds one Quota Burn hook per agent and keeps every other setting.
// Codex asks the user to approve a new hook; this installer never does it.
import { chmod,copyFile,mkdir,readFile,readdir,realpath,rename,writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname,join,resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TIMEOUT=8*24*60*60,NAME='quota-burn';
const read=async file=>readFile(file,'utf8').catch(e=>{if(e.code==='ENOENT')return null;throw e;});
const parse=text=>text===null||!text.trim()?{}:JSON.parse(text.replace(/^\uFEFF/,''));
const quote=value=>/^[\w./:@-]+$/.test(value)?value:`"${value}"`;
export function hookCommand(script,provider,{platform=process.platform,node=process.execPath}={}) {
  if(platform!=='win32')return `node ${quote(script)} ${provider}`;
  const ps=['&',node,script,provider].map((v,i)=>i?`'${v.replaceAll("'","''")}'`:v).join(' ');
  return 'powershell.exe -NoProfile -NonInteractive -EncodedCommand '+Buffer.from(ps,'utf16le').toString('base64');
}
// Codex and Claude share this format. Match on our script to replace old entries.
export function eventHook(settings,event,hook,mine,{remove=false}={}) {
  const next=structuredClone(settings);next.hooks??={};
  const groups=(next.hooks[event]||[]).map(g=>({...g,hooks:(g.hooks||[]).filter(h=>!mine(h))})).filter(g=>g.hooks.length);
  if(!remove)groups.push({hooks:[hook]});
  if(groups.length)next.hooks[event]=groups;else delete next.hooks[event];
  if(!Object.keys(next.hooks).length)delete next.hooks;
  return next;
}
export function antigravityHook(settings,command,{remove=false}={}) {
  const next=structuredClone(settings);delete next[NAME];
  if(!remove)next[NAME]={PreToolUse:[{matcher:'*',hooks:[{type:'command',command,timeout:TIMEOUT}]}]};
  return next;
}

export async function install({dir,url,token,codex=[],claude=[],antigravity=[],remove=false,check=false,source=dirname(fileURLToPath(import.meta.url))}) {
  const script=join(dir,'hook.mjs'),changed=[];
  const save=async(file,text,mode)=>{
    if(await read(file)===text)return;
    changed.push(file);if(check)return;
    await mkdir(dirname(file),{recursive:true});
    // Follow links so that shared settings stay shared.
    const target=await realpath(file).catch(()=>file),temp=`${target}.${NAME}-tmp`;
    await writeFile(temp,text,mode?{mode}:{});if(mode)await chmod(temp,mode);await rename(temp,target);
  };
  if(!remove){
    if(!/^https?:\/\//.test(url||'')||!/^[a-f0-9]{64}$/.test(token||''))throw Error('A Quota Burn URL and hook token are required.');
    await save(join(dir,'hook.json'),JSON.stringify({url,token})+'\n',0o600);
    if(resolve(source)!==resolve(dir)){
      await save(script,await readFile(join(source,'hook.mjs'),'utf8'));
      await save(join(dir,'relay.mjs'),await readFile(join(source,'relay.mjs'),'utf8'),0o755);
    }
  }
  const merge=async(file,change)=>{
    const original=await read(file),before=parse(original),after=change(before);
    if(JSON.stringify(before)===JSON.stringify(after))return;
    if(original!==null&&!check)await copyFile(file,`${file}.before-${NAME}`,1).catch(e=>{if(e.code!=='EEXIST')throw e;});
    await save(file,JSON.stringify(after,null,2)+'\n');
  };
  const command=provider=>hookCommand(script,provider);
  // Codex can hold every model request. Claude and Antigravity hold before a
  // tool: T3 ends their turns when a submitted message stays unanswered.
  for(const home of codex)await merge(join(home,'hooks.json'),s=>eventHook(s,'PreModelRequest',{type:'command',command:command('codex'),timeout:TIMEOUT},h=>h.command===command('codex'),{remove}));
  for(const home of claude)await merge(join(home,'settings.json'),s=>eventHook(s,'PreToolUse',{type:'command',command:command('claude'),timeout:TIMEOUT},h=>h.command===command('claude'),{remove}));
  for(const profile of antigravity)await merge(join(profile,'config','hooks.json'),s=>antigravityHook(s,command('antigravity'),{remove}));
  return changed;
}

// T3 keeps a private Antigravity profile for each provider instance.
export async function antigravityProfiles(t3Home) {
  const root=join(t3Home,'userdata','providers','antigravity');
  return (await readdir(root,{withFileTypes:true}).catch(e=>{if(e.code==='ENOENT')return [];throw e;}))
    .filter(e=>e.isDirectory()&&/^[a-f0-9]{64}$/.test(e.name)).map(e=>join(root,e.name));
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const args=process.argv.slice(2),flag=n=>args.includes(`--${n}`),values=n=>args.flatMap((a,i)=>a===`--${n}`&&args[i+1]?[args[i+1]]:[]);
  try{
    const dir=resolve(values('dir')[0]||dirname(fileURLToPath(import.meta.url)));
    const saved=parse(await read(join(dir,'hook.json'))),tokenFile=values('token-file')[0];
    const token=tokenFile?(await readFile(tokenFile,'utf8')).trim():saved.token;
    const t3=values('t3').length?values('t3'):[join(homedir(),'.t3')];
    const changed=await install({dir,url:values('url')[0]||saved.url,token,remove:flag('remove'),check:flag('check'),
      codex:values('codex').length?values('codex'):[process.env.CODEX_HOME||join(homedir(),'.codex')],
      claude:values('claude').length?values('claude'):[process.env.CLAUDE_CONFIG_DIR||join(homedir(),'.claude')],
      antigravity:(await Promise.all(t3.map(antigravityProfiles))).flat()});
    console.log(JSON.stringify({changed}));
  }catch(e){console.error(e.message);process.exitCode=1;}
}
