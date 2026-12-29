// Installs or removes the agent hooks for a Quota Burn running on this machine.
import { spawnSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DATA,ROOT,T3_HOME } from '../server/paths.mjs';
import { hookToken } from '../server/hook-token.mjs';

await mkdir(DATA,{recursive:true});await hookToken(DATA);
const port=process.env.QP_PORT||'4317';
const result=spawnSync(process.execPath,[join(ROOT,'hooks','install.mjs'),'--dir',join(DATA,'hooks'),'--url',`http://127.0.0.1:${port}`,
  '--token-file',join(DATA,'hook-token'),'--t3',T3_HOME,...process.argv.slice(2)],{stdio:'inherit',windowsHide:true});
process.exitCode=result.status??1;
