import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createProgressStore} from './progress.mjs';
import {createAuth} from './auth.mjs';
test('concurrent movie updates persist atomically and survive a new store instance',async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'streamroom-progress-'));
 t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const a='a'.repeat(64),b='b'.repeat(64);
 const store=createProgressStore(dir);
 await Promise.all([store.set(a,'first',20,100),store.set(a,'second',30,100),store.set(b,'first',40,100)]);
 const restored=createProgressStore(dir);
 const first=await restored.get(a),second=await restored.get(b);
 assert.equal(first.first.time,20);assert.equal(first.second.time,30);assert.equal(second.first.time,40);
 assert.equal((await fs.stat(path.join(dir,a+'.json'))).mode&0o777,0o600);
});
test('basic authentication has isolated stable profiles and guest has no profile',async()=>{
 const auth=createAuth({AUTH_MODE:'basic',USERS_JSON:'{"alice":"alice-long-password","bob":"bob-long-password"}'});
 const check=(u,p)=>auth.check({headers:{authorization:'Basic '+Buffer.from(u+':'+p).toString('base64')}});
 const a=await check('alice','alice-long-password'),b=await check('bob','bob-long-password');
 assert.notEqual(a.profile.id,b.profile.id);assert.equal(a.profile.name,'alice');assert.equal((await check('alice','wrong')).profile,undefined);
 assert.equal((await createAuth({AUTH_MODE:'none'}).check({headers:{}})).profile,undefined);
});
