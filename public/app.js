'use strict';
const $=id=>document.getElementById(id);
let movies=[],selected=null,mode='all',featured=null,playing=null;
const progressKey='streamroom.progress.v1';
let history={},profile,playProfile,saveChain=Promise.resolve(),pendingWrites=0,loading=false,syncFailed=false,writeFailed=false;
function localHistory(){try{return JSON.parse(localStorage.getItem(progressKey)||'{}')||{};}catch{return {};}}
function syncStatus(text,error=false){$('syncState').textContent=text;$('syncState').dataset.error=String(error);}
async function syncProgress(){
 await saveChain;
 const r=await fetch('/api/progress',{cache:'no-store'});
 if(!r.ok)throw Error('Could not load viewing progress');
 const d=await r.json();
 if(playing)return;
 const nextProfile=d.profile||null;
 if(profile?.id!==nextProfile?.id){writeFailed=false;}
 profile=nextProfile;
 history=profile?d.history:localHistory();
 $('viewer').hidden=false;
 $('viewerName').textContent=profile?.name||'Guest';
 $('viewerName').title=profile?.name||'Guest';
 syncFailed=false;
 syncStatus(profile?(writeFailed?'Last save failed':'Synced across devices'):'Saved on this device',writeFailed&&!!profile);
}
const safeImage=(p,size)=>typeof p==='string'&&/^\/[A-Za-z0-9_.-]+$/.test(p)?`https://image.tmdb.org/t/p/${size}${p}`:'';
function image(el,p,size){const src=safeImage(p,size);el.hidden=!src;if(src)el.src=src;else el.removeAttribute('src');el.onerror=()=>{el.hidden=true;};}
function meta(m){return [m.year,m.runtime?`${m.runtime} min`:null,m.genres?.join(' / '),m.rating!=null?`TMDB ${m.rating.toFixed(1)}/10`:null].filter(Boolean).join(' · ');}
function saved(m){const p=history[m.id];return p&&p.time>5&&p.duration>0&&p.time/p.duration<.96?p:null;}
function make(tag,cls,text){const el=document.createElement(tag);if(cls)el.className=cls;if(text!=null)el.textContent=text;return el;}
function hero(){featured=[...movies].sort((a,b)=>b.added-a.added).find(m=>m.backdrop)||movies[0]||null;$('heroPlay').hidden=!featured;if(!featured){$('heroTitle').textContent='Make tonight a movie night.';$('heroDesc').textContent='Your personal collection, ready whenever you are.';$('heroMeta').textContent='';image($('heroImage'),null,'w1280');return;}$('heroTitle').textContent=featured.title;$('heroMeta').textContent=meta(featured);$('heroDesc').textContent=featured.description||'Available in your private library.';image($('heroImage'),featured.backdrop,'w1280');}
function render(){const q=$('search').value.toLowerCase().trim(),g=$('genre').value;const filtered=movies.filter(m=>(mode==='all'||saved(m))&&(!q||[m.title,m.filename,m.year,...(m.cast||[])].join(' ').toLowerCase().includes(q))&&(!g||m.genres?.includes(g)));const sort=$('sort').value;filtered.sort((a,b)=>sort==='title'?a.title.localeCompare(b.title):sort==='rating'?(b.rating??-1)-(a.rating??-1):sort==='year'?Number(b.year||0)-Number(a.year||0):mode==='resume'?(history[b.id]?.updated||0)-(history[a.id]?.updated||0):b.added-a.added);$('movies').replaceChildren();$('count').textContent=`${filtered.length} ${filtered.length===1?'movie':'movies'}`;$('sectionTitle').textContent=mode==='all'?'Your library':'Continue watching';$('empty').hidden=filtered.length>0;$('empty').textContent=movies.length?'No movies match this view.':'Your library is empty. Add MP4 files to the video directory and rescan.';for(const m of filtered){const card=make('button','movie');card.setAttribute('aria-label',`Open ${m.title}`);const poster=make('div','poster');poster.append(make('span','placeholder',m.title));if(m.poster){const img=make('img');img.alt='';img.loading='lazy';image(img,m.poster,'w342');poster.append(img);}if(m.rating!=null)poster.append(make('span','rating',`TMDB ${m.rating.toFixed(1)}`));const p=saved(m);if(p){const bar=make('progress','progress');bar.max=p.duration;bar.value=p.time;bar.setAttribute('aria-label','Playback progress');poster.append(bar);}card.append(poster,make('span','movietitle',m.title),make('span','sub',[m.year,m.genres?.[0]].filter(Boolean).join(' · ')||'MP4'));card.onclick=()=>details(m);$('movies').append(card);}}
async function load(){if(loading)return;loading=true;try{await syncProgress();const r=await fetch('/api/library',{cache:'no-store'});if(!r.ok)throw Error('Library unavailable');const d=await r.json();movies=d.movies;const current=$('genre').value;const genres=[...new Set(movies.flatMap(m=>m.genres||[]))].sort();$('genre').replaceChildren(new Option('All genres',''),...genres.map(g=>new Option(g,g)));if(genres.includes(current))$('genre').value=current;$('status').textContent=d.error||(d.scanning?`Updating library${d.pending?` · ${d.pending} metadata lookups remaining`:''}…`:!d.metadataEnabled?'TMDB is not configured. Local files remain playable.':'');hero();render();}catch(e){$('status').textContent=e.message;syncFailed=true;if(profile)syncStatus('Sync unavailable',true);}finally{loading=false;}}
function details(m){selected=m;$('detailTitle').textContent=m.title;$('detailMeta').textContent=meta(m);$('detailDesc').textContent=m.description||'No movie metadata available.';$('cast').textContent=m.cast?.length?'Starring '+m.cast.join(', '):'';$('filename').textContent=m.filename;image($('detailImage'),m.backdrop||m.poster,'w780');$('tmdbLink').hidden=!m.tmdbId;if(m.tmdbId)$('tmdbLink').href=`https://www.themoviedb.org/movie/${m.tmdbId}`;const p=saved(m);$('play').textContent=p?'▶  Resume':'▶  Play';$('restart').hidden=!p;if(!$('detail').open)$('detail').showModal();}
const video=$('video');
let lastSaved=0,readyToSave=false,lastPosition=null,starting=false;
function snapshot(){
 if(!playing||!readyToSave||video.seeking||!Number.isFinite(video.duration)||video.duration<=0||!Number.isFinite(video.currentTime))return null;
 const time=Math.max(0,Math.min(video.currentTime,video.duration));
 return {movieId:playing.id,profileId:playProfile?.id,time,duration:video.duration};
}
function writeProgress(data){
 return fetch('/api/progress',{method:'PUT',headers:{'Content-Type':'application/json','X-Streamroom':'1'},body:JSON.stringify(data),keepalive:true}).then(async r=>{
   if(!r.ok)throw Error(r.status===409?'Viewer changed. Reload the page.':'Progress could not be saved');
   return (await r.json()).entry;
 });
}
function save(unloading=false){
 const data=snapshot();if(!data)return;
 const key=[data.movieId,data.time,data.duration].join(':');
 if(key===lastPosition&&!syncFailed&&!writeFailed)return;
 lastPosition=key;
 history[data.movieId]={time:data.time,duration:data.duration,updated:Date.now()};
 if(!playProfile){try{localStorage.setItem(progressKey,JSON.stringify(history));}catch{}return;}
 if(unloading){void writeProgress(data).catch(()=>{});return;}
 pendingWrites++;syncStatus('Saving progress…');
 saveChain=saveChain.then(async()=>{
   try{await writeProgress(data);syncFailed=false;writeFailed=false;}
   catch(e){syncFailed=true;writeFailed=true;syncStatus(e.message,true);}
   finally{pendingWrites--;if(!pendingWrites&&!syncFailed)syncStatus('Synced across devices');}
 });
}
async function play(m,restart=false){
 if(!m||starting||playing)return;
 starting=true;
 try{
   // Refresh the other device's most recent position immediately before opening.
   await syncProgress();
   playing=m;playProfile=profile;lastSaved=0;lastPosition=null;readyToSave=false;
   $('playerTitle').textContent=m.title;$('videoError').textContent='';
   if($('detail').open)$('detail').close();
   $('player').showModal();
   const p=restart?null:saved(m);
   video.onloadedmetadata=()=>{
     if(p&&Number.isFinite(video.duration)&&p.time<video.duration-1){
       video.currentTime=p.time;
       readyToSave=!video.seeking;
     }else readyToSave=true;
     video.play().catch(()=>{});
   };
   video.src=`/video/${m.id}`;video.play().catch(()=>{});
 }catch(e){$('status').textContent=e.message;syncStatus('Sync unavailable',true);}
 finally{starting=false;}
}
video.addEventListener('timeupdate',()=>{if(Date.now()-lastSaved>10000){save();lastSaved=Date.now();}});
video.addEventListener('seeked',()=>{readyToSave=true;save();});
video.addEventListener('pause',()=>save());
video.addEventListener('ended',()=>{save();render();});
video.addEventListener('error',()=>{if(playing)$('videoError').textContent='Playback failed. Check the MP4 codec and server connection.';});
$('player').addEventListener('close',()=>{save();playing=null;readyToSave=false;video.pause();video.removeAttribute('src');video.load();render();});
window.addEventListener('pagehide',()=>save(true));
document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='hidden')save(true);else if(!playing&&!$('detail').open)void load();});
$('back').onclick=()=>$('player').close();$('closeDetail').onclick=()=>$('detail').close();$('heroPlay').onclick=()=>play(featured);$('play').onclick=()=>play(selected);$('restart').onclick=()=>play(selected,true);for(const id of ['search','genre','sort'])$(id).addEventListener(id==='search'?'input':'change',render);for(const id of ['all','resume'])$(id).onclick=()=>{mode=id;for(const x of ['all','resume'])$(x).classList.toggle('active',x===id);render();};$('refresh').onclick=async()=>{try{await fetch('/api/rescan',{method:'POST',headers:{'X-Streamroom':'1'}});await load();}catch{$('status').textContent='Rescan failed.';}};load();setInterval(()=>{if(!$('player').open&&!$('detail').open)load();},10000);
