import {test} from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync, sign} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createAuth} from './auth.mjs';
const team='test.cloudflareaccess.com', aud='streamroom-audience';
const config={AUTH_MODE:'cloudflare',CF_ACCESS_TEAM_DOMAIN:team,CF_ACCESS_AUD:aud};
const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048});
const jwk={...publicKey.export({format:'jwk'}),kid:'key1',alg:'RS256',use:'sig'};
const enc=o=>Buffer.from(JSON.stringify(o)).toString('base64url');
function jwt(claims={},header={},key=privateKey){const now=Math.floor(Date.now()/1000);const input=enc({alg:'RS256',kid:'key1',...header})+'.'+enc({iss:'https://'+team,aud:[aud],type:'app',exp:now+600,iat:now-5,nbf:now-5,...claims});return input+'.'+sign('RSA-SHA256',Buffer.from(input),key).toString('base64url');}
const req=token=>({headers:{'cf-access-jwt-assertion':token}});
test('Cloudflare verifies JWT signature, issuer, audience, type and time; caches keys',async()=>{
 let requests=0;const auth=createAuth(config,async url=>{requests++;assert.equal(url.href,'https://'+team+'/cdn-cgi/access/certs');return Response.json({keys:[jwk]});});
 assert.equal(await auth.authorized(req(undefined)),false);
 assert.equal(await auth.authorized({headers:{'cf-access-authenticated-user-email':'fake@example.com'}}),false);
 assert.equal(await auth.authorized(req(jwt())),true);
 assert.equal(await auth.authorized(req(jwt())),true);
 const now=Math.floor(Date.now()/1000);
 for(const bad of [jwt({aud:['other']}),jwt({iss:'https://other.cloudflareaccess.com'}),jwt({exp:now-1}),jwt({nbf:now+600}),jwt({type:'org'}),jwt({exp:undefined}),jwt({}, {alg:'none'}),jwt({}, {kid:'unknown'}),jwt({}, {},generateKeyPairSync('rsa',{modulusLength:2048}).privateKey),'invalid',jwt().replace(/\.[^.]+$/,'.AAAA')]) assert.equal(await auth.authorized(req(bad)),false);
 assert.equal(requests,1);
 const offline=createAuth(config,async()=>{throw Error('offline');});assert.equal(await offline.authorized(req(jwt())),false);
});
test('configuration fails closed; none mode only allows loopback',async()=>{
 assert.throws(()=>createAuth({AUTH_MODE:'cloudflare'}));assert.throws(()=>createAuth({...config,CF_ACCESS_TEAM_DOMAIN:'example.com'}));assert.throws(()=>createAuth({AUTH_MODE:'invalid'}));assert.throws(()=>createAuth({AUTH_MODE:'none',HOST:'0.0.0.0'}));assert.throws(()=>createAuth({}));assert.equal(await createAuth({AUTH_MODE:'none'}).authorized({headers:{}}),true);
});
async function start(t,mode,extra={}){const dir=await fs.mkdtemp(path.join(os.tmpdir(),'streamroom-auth-'));const vid=path.join(dir,'videos');await fs.mkdir(vid);await fs.writeFile(path.join(vid,'Example.mp4'),'0123456789');const mock=path.join(dir,'mock.mjs');await fs.writeFile(mock,`globalThis.fetch=async url=>{if(url.href!==${JSON.stringify('https://'+team+'/cdn-cgi/access/certs')})throw Error('unexpected URL');return Response.json(${JSON.stringify({keys:[jwk]})});};`);const child=spawn(process.execPath,['--import',mock,'server.mjs'],{env:{...process.env,...config,AUTH_MODE:mode,HOST:'127.0.0.1',PORT:'0',VIDEO_DIR:vid,DATA_DIR:path.join(dir,'data'),TMDB_TOKEN:'',USERS_JSON:'',AUTH_DEBUG:'false',CF_ACCESS_COOKIE_FALLBACK:'false',...extra},stdio:['ignore','pipe','pipe']});let out='',err='';child.stdout.on('data',d=>out+=d);child.stderr.on('data',d=>err+=d);t.after(async()=>{if(child.exitCode===null){child.kill();await once(child,'exit');}await fs.rm(dir,{recursive:true,force:true});});let port;for(let i=0;i<100;i++){port=out.match(/port: (\d+)/)?.[1];if(port)break;await new Promise(r=>setTimeout(r,30));}assert.ok(port,err);return 'http://127.0.0.1:'+port;}
test('Cloudflare protects HTML, API and video routes without Basic Auth challenge',async t=>{const base=await start(t,'cloudflare');const headers={'Cf-Access-Jwt-Assertion':jwt()};const denied=await fetch(base+'/');assert.equal(denied.status,401);assert.equal(denied.headers.get('www-authenticate'),null);assert.equal((await fetch(base+'/',{headers})).status,200);assert.equal((await fetch(base+'/api/library')).status,401);let d;for(let i=0;i<50;i++){d=await (await fetch(base+'/api/library',{headers})).json();if(d.movies.length)break;await new Promise(r=>setTimeout(r,20));}const url=base+'/video/'+d.movies[0].id;assert.equal((await fetch(url)).status,401);const r=await fetch(url,{headers:{...headers,Range:'bytes=2-5'}});assert.equal(r.status,206);assert.equal(await r.text(),'2345');});
test('none mode needs no password',async t=>{const base=await start(t,'none');assert.equal((await fetch(base+'/')).status,200);assert.equal((await fetch(base+'/api/library')).status,200);});

test('optional signed cookie fallback is disabled by default and rejects invalid assertions',async()=>{
 const fetchKeys=async()=>Response.json({keys:[jwk]});
 const cookie='CF_Authorization='+jwt();
 const defaultAuth=createAuth(config,fetchKeys);
 assert.equal((await defaultAuth.check({headers:{cookie}})).reason,'missing_access_token');
 const auth=createAuth({...config,CF_ACCESS_COOKIE_FALLBACK:'true'},fetchKeys);
 assert.deepEqual(await auth.check({headers:{cookie}}),{ok:true,reason:'verified',source:'cookie'});
 assert.equal((await auth.check({headers:{cookie:'CF_Authorization='+jwt({aud:['wrong']})}})).reason,'audience_mismatch');
 assert.equal((await auth.check({headers:{cookie,'cf-access-jwt-assertion':'bad'}})).reason,'malformed_access_token');
 assert.equal((await auth.check({headers:{cookie:cookie+'; '+cookie}})).reason,'multiple_access_cookies');
});
test('debug endpoint is opt-in and returns only redacted validation details before authentication',async t=>{
 const disabled=await start(t,'cloudflare');
 assert.equal((await fetch(disabled+'/_debug/headers')).status,401);
 assert.equal((await fetch(disabled+'/_debug/headers',{headers:{'cf-access-jwt-assertion':jwt()}})).status,404);
 const base=await start(t,'cloudflare',{AUTH_DEBUG:'true'});
 const r=await fetch(base+'/_debug/headers',{headers:{'cf-access-jwt-assertion':jwt({aud:['wrong']}),'cf-access-authenticated-user-email':'private@example.com',cookie:'CF_Authorization=secret-cookie',authorization:'Basic secret-password','cf-connecting-ip':'192.0.2.1'}});
 assert.equal(r.status,200);assert.equal(r.headers.get('cache-control'),'no-store');
 const body=await r.text();
 for(const secret of ['private@example.com','secret-cookie','secret-password','192.0.2.1','wrong'])assert.ok(!body.includes(secret));
 const d=JSON.parse(body);
 assert.equal(d.authenticated,false);assert.equal(d.reason,'audience_mismatch');assert.equal(d.cloudflareHeaders['cf-access-jwt-assertion'],true);assert.equal(d.cloudflareHeaders['cookie: CF_Authorization'],true);
 assert.equal((await fetch(base+'/api/library')).status,401);
 const valid=await (await fetch(base+'/_debug/headers',{headers:{'cf-access-jwt-assertion':jwt()}})).json();
 assert.equal(valid.authenticated,true);assert.equal(valid.reason,'verified');
 const missing=await (await fetch(base+'/_debug/headers')).json();assert.equal(missing.reason,'missing_access_token');
});

test('progress follows verified Cloudflare subject across devices and isolates viewers',async t=>{
 const base=await start(t,'cloudflare');
 const alice=()=>({'Cf-Access-Jwt-Assertion':jwt({sub:'alice-id',email:'alice@example.com'})});
 const aliceSecond=()=>({'Cf-Access-Jwt-Assertion':jwt({sub:'alice-id',email:'new-alice@example.com'})});
 const bob=()=>({'Cf-Access-Jwt-Assertion':jwt({sub:'bob-id',email:'bob@example.com'}),'Cf-Access-Authenticated-User-Email':'alice@example.com'});
 const profile=async headers=>{const r=await fetch(base+'/api/progress',{headers});assert.equal(r.status,200);return r.json();};
 const put=(headers,body,extra={})=>fetch(base+'/api/progress',{method:'PUT',headers:{...headers,'Content-Type':'application/json','X-Streamroom':'1',...extra},body:JSON.stringify(body)});
 assert.equal((await fetch(base+'/api/progress')).status,401);
 const a=await profile(alice()),b=await profile(bob());
 assert.notEqual(a.profile.id,b.profile.id);
 assert.equal(a.profile.name,'alice@example.com');assert.equal(b.profile.name,'bob@example.com');
 assert.equal(a.profile.id,(await profile(aliceSecond())).profile.id);
 assert.deepEqual(a.history,{});
 let lib;for(let i=0;i<50;i++){lib=await (await fetch(base+'/api/library',{headers:alice()})).json();if(lib.movies.length)break;await new Promise(r=>setTimeout(r,20));}
 const movieId=lib.movies[0].id;
 const progress={profileId:a.profile.id,movieId,time:240,duration:600};
 assert.equal((await put({},progress)).status,401);
 assert.equal((await put(bob(),progress)).status,409);
 assert.equal((await put(alice(),progress,{'X-Streamroom':'0'})).status,403);
 assert.equal((await put(alice(),{...progress,time:700})).status,400);
 assert.equal((await put(alice(),{...progress,movieId:'missing'})).status,404);
 assert.equal((await put(alice(),progress)).status,200);
 assert.equal((await profile(aliceSecond())).history[movieId].time,240);
 assert.deepEqual((await profile(bob())).history,{});
 assert.equal((await put(bob(),{...progress,profileId:b.profile.id,time:70})).status,200);
 assert.equal((await profile(bob())).history[movieId].time,70);
 assert.equal((await profile(alice())).history[movieId].time,240);
 const noSubject={'Cf-Access-Jwt-Assertion':jwt({sub:'',email:'alice@example.com'})};
 assert.equal((await profile(noSubject)).profile,null);assert.equal((await put(noSubject,progress)).status,403);
 assert.equal((await put(aliceSecond(),{...progress,time:600})).status,200);
 assert.equal((await profile(alice())).history[movieId].time,600);
});
