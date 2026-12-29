import { createHash,randomBytes,timingSafeEqual } from 'node:crypto';
import { readFile,writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const digest=value=>createHash('sha256').update(value).digest();
// Created once in the private data folder. The hook installer copies it.
export async function hookToken(dir) {
  const file=join(dir,'hook-token');
  await writeFile(file,randomBytes(32).toString('hex')+'\n',{flag:'wx',mode:0o600}).catch(e=>{if(e.code!=='EEXIST')throw e;});
  const token=(await readFile(file,'utf8')).trim();
  if(!/^[a-f0-9]{64}$/.test(token))throw Error('Invalid hook token. Remove it and restart Quota Burn.');
  const expected=digest(`Bearer ${token}`);
  return {authorized:header=>typeof header==='string'&&timingSafeEqual(expected,digest(header))};
}
