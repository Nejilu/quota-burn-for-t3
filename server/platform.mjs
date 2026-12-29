import { join, win32, posix } from 'node:path';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';

export function bundledBinary(root, kind, platform=process.platform, arch=process.arch) {
  if (!['win32','linux'].includes(platform) || !['x64','arm64'].includes(arch))
    throw new Error(`Unsupported platform: ${platform}/${arch}. Use Windows or Linux x64/arm64.`);
  if (kind==='t3') return join(root,'node_modules','@t3code',`t3-${platform}-${arch}`,platform==='win32'?'t3.exe':'t3');
  if (kind==='claude') return join(root,'node_modules','@anthropic-ai',`claude-code-${platform}-${arch}`,platform==='win32'?'claude.exe':'claude');
  if (kind==='codex') {
    const target=(arch==='x64'?'x86_64':'aarch64')+(platform==='win32'?'-pc-windows-msvc':'-unknown-linux-musl');
    return join(root,'node_modules','@openai',`codex-${platform}-${arch}`,'vendor',target,'bin',platform==='win32'?'codex.exe':'codex');
  }
  throw new Error('Unknown binary.');
}

// Older T3 packages include the executable. Newer ones download it to the user's
// T3 folder on first start.
export function t3Binary(root, {home=homedir(),platform=process.platform,arch=process.arch}={}) {
  const bundled=bundledBinary(root,'t3',platform,arch);
  if (existsSync(bundled)) return bundled;
  const versions=join(home,'.t3','runtime','versions'),name=platform==='win32'?'t3.exe':'t3';
  let found=[];try{found=readdirSync(versions).filter(v=>/^\d+\.\d+\.\d+/.test(v)&&existsSync(join(versions,v,name)));}catch{}
  found.sort((a,b)=>b.localeCompare(a,'en',{numeric:true}));
  return found.length?join(versions,found[0],name):bundled;
}

// A remote Windows path must not be resolved against the Linux container's cwd.
export function workspaceKey(path) {
  if (typeof path!=='string'||!path.trim()) return '';
  if (/^(?:[a-z]:[\\/]|\\\\)/i.test(path)) return win32.normalize(path).replace(/[\\/]+$/,'').toLowerCase();
  return posix.normalize(path).replace(/\/$/,'')||'/';
}
export function sameWorkspace(a,b) {return !!workspaceKey(a)&&workspaceKey(a)===workspaceKey(b);}

export function overlappingWorkspace(a,b) {
  const x=workspaceKey(a),y=workspaceKey(b);if(!x||!y)return false;
  const sep=/^[a-z]:|^\\\\/i.test(x)?'\\':'/';
  return x===y||x.startsWith(y.endsWith(sep)?y:y+sep)||y.startsWith(x.endsWith(sep)?x:x+sep);
}
