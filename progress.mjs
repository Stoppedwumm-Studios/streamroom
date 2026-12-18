import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

// Each profile owns one small file; serialize writes for that profile to prevent
// simultaneous devices from overwriting unrelated movies. Atomic rename preserves
// the last complete file even if the process stops during a write.
export function createProgressStore(directory) {
  const queues=new Map();
  function file(id){
    if(!/^[a-f0-9]{64}$/.test(id))throw Error('Invalid profile');
    return path.join(directory,id+'.json');
  }
  async function read(id){
    try{
      const data=JSON.parse(await fs.readFile(file(id),'utf8'));
      if(!data||typeof data!=='object'||Array.isArray(data))throw Error('Invalid progress file');
      return data;
    }catch(error){if(error.code==='ENOENT')return {};throw error;}
  }
  async function get(id){
    await queues.get(id)?.catch(()=>{});
    return read(id);
  }
  async function set(id,movieId,time,duration){
    const previous=queues.get(id)||Promise.resolve();
    const update=previous.catch(()=>{}).then(async()=>{
      await fs.mkdir(directory,{recursive:true,mode:0o700});
      const history=await read(id);
      const entry={time,duration,updated:Date.now()};
      history[movieId]=entry;
      const target=file(id),tmp=target+'.'+randomUUID()+'.tmp';
      try{
        await fs.writeFile(tmp,JSON.stringify(history),{mode:0o600,flag:'wx'});
        await fs.rename(tmp,target);
      }finally{await fs.rm(tmp,{force:true});}
      return entry;
    });
    queues.set(id,update);
    try{return await update;}finally{if(queues.get(id)===update)queues.delete(id);}
  }
  return {get,set};
}

export async function readProgressBody(req){
  if((req.headers['content-type']||'').split(';')[0].trim().toLowerCase()!=='application/json')return {status:415};
  if(Number(req.headers['content-length'])>4096)return {status:413};
  let size=0;const chunks=[];
  for await(const chunk of req){
    size+=chunk.length;
    if(size<=4096)chunks.push(chunk);
  }
  if(size>4096)return {status:413};
  try{return {status:200,body:JSON.parse(Buffer.concat(chunks).toString('utf8'))};}
  catch{return {status:400};}
}
