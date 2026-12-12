import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp,readFile,readdir,rm,writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';

test('corrupt file is quarantined intact; replacement starts disabled and needs an explicit decision',async t=>{
  const portProbe=createServer();
  portProbe.listen(0,'127.0.0.1');
  await once(portProbe,'listening');
  const port=portProbe.address().port;
  await new Promise(resolve=>portProbe.close(resolve));
  const dir=await mkdtemp(join(tmpdir(),'cmdbdependencies-recovery-'));
  const corrupt=Buffer.alloc(4096,0x61);
  await writeFile(join(dir,'dependencies.sqlite'),corrupt);
  const worker=spawn(process.execPath,['server.mjs'],{
    cwd:new URL('../',import.meta.url),
    env:{STATE_DIR:dir,PORT:String(port),DEPENDENCIES_ADMIN_TOKEN:'isolated-fixture-token'},
    stdio:['ignore','pipe','pipe']
  });
  let output='';
  worker.stderr.on('data',chunk=>{output+=chunk;});
  worker.stdout.on('data',chunk=>{output+=chunk;});
  t.after(async()=>{
    if (worker.exitCode===null) {
      const done=once(worker,'exit');
      worker.kill();
      await done;
    }
    await rm(dir,{recursive:true,force:true});
  });
  const base='http://127.0.0.1:'+port;
  let response;
  for(let n=0;n<80 && worker.exitCode===null;n++) {
    response=await fetch(base+'/admin/status',{headers:{authorization:'Bearer isolated-fixture-token'}}).catch(()=>null);
    if (response) break;
    await wait(50);
  }
  assert.equal(response?.status,200,output);
  const state=await response.json();
  assert.equal(state.settings.enabled,false);
  assert.equal(state.index.error,'index_corrupt_quarantined');
  assert.deepEqual(state.candidates,[]);
  const quarantine=(await readdir(dir)).find(name=>name.startsWith('dependencies.sqlite.quarantine-'));
  assert.deepEqual(await readFile(join(dir,quarantine)),corrupt);
  assert.doesNotMatch(output,/isolated-fixture-token/);
});
