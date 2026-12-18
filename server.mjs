import http from 'node:http';
import fs from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {createAuth} from './auth.mjs';
import {createProgressStore,readProgressBody} from './progress.mjs';
import {pipeline} from 'node:stream/promises';
const root=path.dirname(fileURLToPath(import.meta.url));
const videos=path.resolve(process.env.VIDEO_DIR||'/srv/videos');
const data=path.resolve(process.env.DATA_DIR||path.join(root,'data'));
const token=process.env.TMDB_TOKEN||'';
const language=process.env.TMDB_LANGUAGE||'en-US';
const auth=createAuth();
const authDebug=process.env.AUTH_DEBUG==='true';
if(authDebug) console.warn('AUTH_DEBUG enabled: redacted diagnostics available at /_debug/headers');
async function authDiagnostic(req){
 const result=auth.check?await auth.check(req):{ok:await auth.authorized(req),reason:'not_cloudflare_mode'};
 const has=name=>Object.hasOwn(req.headers,name);
 return {authMode:auth.mode,authenticated:result.ok,reason:result.reason,tokenSource:result.source||null,
   cookieFallback:auth.cookieFallback||false,
   cloudflareHeaders:{
     'cf-access-jwt-assertion':has('cf-access-jwt-assertion'),
     'cf-access-authenticated-user-email':has('cf-access-authenticated-user-email'),
     'cf-ray':has('cf-ray'),
     'cf-connecting-ip':has('cf-connecting-ip'),
     'x-forwarded-proto':has('x-forwarded-proto'),
     'cookie: CF_Authorization':(req.headers.cookie||'').split(';').some(x=>x.trim().startsWith('CF_Authorization='))
   }};
}
await fs.mkdir(data,{recursive:true,mode:0o700});
const progress=createProgressStore(path.join(data,'progress'));
const cacheFile=path.join(data,'metadata.json');
let cache={};try{cache=JSON.parse(await fs.readFile(cacheFile,'utf8'));}catch(e){if(e.code!=='ENOENT')console.error('Metadata cache unreadable:',e.message);}
let library=new Map(), scanning=false, scanError='', pending=0;
const hash=s=>createHash('sha256').update(s).digest('hex');
const normalize=s=>s.normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');
async function tmdb(endpoint,params={}){const url=new URL('https://api.themoviedb.org/3/'+endpoint);for(const [k,v] of Object.entries({language,...params}))url.searchParams.set(k,v);const r=await fetch(url,{headers:{Authorization:`Bearer ${token}`,Accept:'application/json'},signal:AbortSignal.timeout(10000)});if(!r.ok)throw Error('TMDB HTTP '+r.status);return r.json();}
function guess(file){let title=path.basename(file,'.mp4').replace(/\.mp4$/i,'');const override=title.match(/\[tmdb-(\d+)\]/i); title=title.replace(/\[tmdb-\d+\]/ig,'').replace(/[._]/g,' ');const year=title.match(/(?:^|[ (\[])(19\d{2}|20\d{2})(?=$|[ )\]])/);if(year)title=title.slice(0,year.index).trim();title=title.replace(/\b(?:720p|1080p|2160p|4k|bluray|web[- ]?dl|x264|x265|h264|h265)\b.*$/i,'').trim();return {title:title||path.basename(file),year:year?.[1]||'',override:override?.[1]||''};}
async function metadata(g){if(!token)return null;let id=g.override;if(!id){const result=await tmdb('search/movie',{query:g.title,include_adult:'false',...(g.year?{year:g.year}:{})});const exact=result.results.filter(m=>[m.title,m.original_title].some(t=>t&&normalize(t)===normalize(g.title))&&(!g.year||m.release_date?.startsWith(g.year)));if(exact.length!==1)return null;id=exact[0].id;}const m=await tmdb('movie/'+id,{append_to_response:'credits'});return {tmdbId:m.id,title:m.title,year:m.release_date?.slice(0,4)||g.year,description:m.overview||'',rating:m.vote_count?m.vote_average:null,runtime:m.runtime,genres:(m.genres||[]).map(x=>x.name),poster:m.poster_path,backdrop:m.backdrop_path,cast:(m.credits?.cast||[]).slice(0,5).map(x=>x.name),imdbId:m.imdb_id};}
async function walk(dir,result=[]){for(const e of await fs.readdir(dir,{withFileTypes:true})){const p=path.join(dir,e.name);if(e.isDirectory())await walk(p,result);else if(e.isFile()&&/\.mp4$/i.test(e.name)){const st=await fs.stat(p);const rel=path.relative(videos,p);const id=hash(rel).slice(0,32);result.push({id,file:p,filename:rel,size:st.size,added:st.mtimeMs,...guess(p)});}}return result;}
async function scan(){if(scanning)return;scanning=true;scanError='';try{const files=await walk(videos);const next=new Map();for(const f of files){const key=JSON.stringify([language,f.title,f.year,f.override]);const c=cache[key];next.set(f.id,{...f,...(c?.value||{}),key});}library=next;pending=0;if(token){for(const f of library.values()){const c=cache[f.key];if(!c||Date.now()-c.time>(c.value?7*86400000:86400000))pending++;}for(const f of library.values()){const c=cache[f.key];if(c&&Date.now()-c.time<(c.value?7*86400000:86400000))continue;try{const value=await metadata(guess(f.file));cache[f.key]={time:Date.now(),value};Object.assign(f,value||{});}catch(e){scanError=e.message;console.error('Metadata:',e.message);pending=0;break;}pending--;}}const tmp=cacheFile+'.tmp';await fs.writeFile(tmp,JSON.stringify(cache),{mode:0o600});await fs.rename(tmp,cacheFile);}catch(e){scanError=e.message;console.error('Scan:',e.message);}finally{scanning=false;pending=0;}}
const publicItem=({file,key,override,...rest})=>rest;
function json(res,status,obj){res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(obj));}
function range(value,size){if(!value)return null;const m=/^bytes=(\d*)-(\d*)$/.exec(value);if(!m||(!m[1]&&!m[2])||!size)return false;let start,end;if(!m[1]){const n=Number(m[2]);if(!Number.isSafeInteger(n)||n<1)return false;start=Math.max(0,size-n);end=size-1;}else{start=Number(m[1]);end=m[2]?Math.min(Number(m[2]),size-1):size-1;}if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start>=size||start>end)return false;return {start,end};}
const staticFiles={'/':['index.html','text/html; charset=utf-8'],'/app.js':['app.js','text/javascript; charset=utf-8'],'/style.css':['style.css','text/css; charset=utf-8']};
const server=http.createServer(async(req,res)=>{res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('X-Frame-Options','DENY');res.setHeader('Content-Security-Policy',"default-src 'self'; img-src 'self' https://image.tmdb.org https://www.themoviedb.org; style-src 'self'; script-src 'self'; media-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'");try{const url=new URL(req.url,'http://localhost');const p=url.pathname;if(p==='/_debug/headers'&&authDebug&&req.method==='GET')return json(res,200,await authDiagnostic(req));const identity=await auth.check(req);if(!identity.ok){if(auth.mode==='basic')res.setHeader('WWW-Authenticate','Basic realm="Streamroom", charset="UTF-8"');return json(res,401,{error:auth.mode==='cloudflare'?'Valid Cloudflare Access token required':'Authentication required'});}if(p==='/api/progress'){
 const profile=identity.profile||null;
 if(req.method==='GET')return json(res,200,{profile,history:profile?await progress.get(profile.id):{}});
 if(req.method!=='PUT')return json(res,405,{error:'Method not allowed'});
 if(!profile)return json(res,403,{error:'No identified viewer'});
 if(req.headers['x-streamroom']!=='1')return json(res,403,{error:'Missing request header'});
 const parsed=await readProgressBody(req);
 if(parsed.status!==200)return json(res,parsed.status,{error:'Invalid progress request'});
 const b=parsed.body;
 if(!b||typeof b!=='object'||Array.isArray(b))return json(res,400,{error:'Invalid progress request'});
 // The supplied profile is only a guard against a browser changing accounts
 // mid-playback; the storage key always comes from verified authentication.
 if(b.profileId!==profile.id)return json(res,409,{error:'Viewer changed; reload the page'});
 if(typeof b.movieId!=='string'||!library.has(b.movieId))return json(res,404,{error:'Movie not found'});
 if(!Number.isFinite(b.time)||!Number.isFinite(b.duration)||b.duration<=0||b.duration>604800||b.time<0||b.time>b.duration)return json(res,400,{error:'Invalid playback position'});
 const entry=await progress.set(profile.id,b.movieId,b.time,b.duration);
 return json(res,200,{entry});
}if(p==='/api/library'&&req.method==='GET')return json(res,200,{movies:[...library.values()].map(publicItem),scanning,pending,error:scanError? 'Library or metadata scan failed; check server logs.':'',metadataEnabled:!!token});if(p==='/api/rescan'&&req.method==='POST'){if(req.headers['x-streamroom']!=='1')return json(res,403,{error:'Missing request header'});void scan();return json(res,202,{ok:true});}if(!['GET','HEAD'].includes(req.method))return json(res,405,{error:'Method not allowed'});const m=p.match(/^\/video\/([a-f0-9]{32})$/);if(m){const f=library.get(m[1]);if(!f)return json(res,404,{error:'Not found'});const resolved=await fs.realpath(f.file),base=await fs.realpath(videos);if(!resolved.startsWith(base+path.sep))return json(res,404,{error:'Not found'});const st=await fs.stat(resolved);if(!st.isFile())return json(res,404,{error:'Not found'});const r=range(req.headers.range,st.size);res.setHeader('Accept-Ranges','bytes');res.setHeader('Cache-Control','private, no-store');if(r===false){res.setHeader('Content-Range',`bytes */${st.size}`);res.writeHead(416);return res.end();}res.setHeader('Content-Type','video/mp4');res.setHeader('Content-Length',r?r.end-r.start+1:st.size);if(r)res.setHeader('Content-Range',`bytes ${r.start}-${r.end}/${st.size}`);res.writeHead(r?206:200);if(req.method==='HEAD'||st.size===0)return res.end();await pipeline(createReadStream(resolved,r||{}),res);return;}if(Object.hasOwn(staticFiles,p)){const [file,type]=staticFiles[p];const content=await fs.readFile(path.join(root,'public',file));res.writeHead(200,{'Content-Type':type,'Content-Length':content.length,'Cache-Control':'no-cache'});return res.end(req.method==='HEAD'?undefined:content);}return json(res,404,{error:'Not found'});}catch(e){if(res.headersSent){res.destroy();return;}if(e.code==='ENOENT')return json(res,404,{error:'Not found'});console.error(e);json(res,500,{error:'Internal error'});}});
server.listen(Number(process.env.PORT||8080),process.env.HOST||'127.0.0.1',()=>console.log('Streamroom listening',server.address(), 'auth:',auth.mode));void scan();setInterval(scan,60000).unref();
