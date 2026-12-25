import {spawn,spawnSync} from 'node:child_process';
import {createServer} from 'node:net';
import {mkdir,stat,rename,unlink} from 'node:fs/promises';
import {createReadStream,createWriteStream} from 'node:fs';
import {createHash} from 'node:crypto';
import {homedir,totalmem} from 'node:os';
import {dirname,join} from 'node:path';
import {pipeline} from 'node:stream/promises';
import {Transform} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';

// Official Apache-2.0 weights from https://huggingface.co/tencent, pinned by commit and SHA-256.
export const QUALITY_MODELS={
  '30b':{name:'Hy-MT3-30B-A3B Q4_K_M',directory:'hy-mt3-30b-a3b-q4',repository:'tencent/Hy-MT3-30B-A3B-GGUF',file:'Hy-MT3-30B-A3B-Q4_K_M.gguf',
    revision:'f42e8581c94e4d1b2259d6171fa199a7fae56edd',size:19502694048,hash:'6e301af0e6d374ff16953dd61665c53e2993ef0b439e2d5ee28f1b6f6570bfea'},
  '7b':{name:'Hy-MT3-7B Q8_0',directory:'hy-mt3-7b-q8',repository:'tencent/Hy-MT3-7B-GGUF',file:'Hy-MT3-7B-Q8_0.gguf',
    revision:'4447cb3fa166b0a9b7219fe942a7fa979ac46423',size:8725748608,hash:'f116ef733c802630375183ba5f6c8f92506f2d354ed708f5b2b9efb7cf621849'},
};
// An external runner may serve any weights, so its translations never share the managed model's cache.
export const EXTERNAL_MODEL={name:'external local model',hash:'custom'};
/** The 30B mixture-of-experts model is better and faster, but needs about 25 GB of memory to itself. */
export function qualityModel(){
  const choice=process.env.EVERYWORD_QUALITY_MODEL??(totalmem()/2**30>=48?'30b':'7b');
  if(!Object.hasOwn(QUALITY_MODELS,choice))throw Object.assign(new Error('Set EVERYWORD_QUALITY_MODEL to 30b or 7b.'),{userFacing:true});
  return QUALITY_MODELS[choice];
}
/**
 * Concurrent sequences for the resident model. Batching raises throughput: on an M1 Max with 64 GB,
 * 16 slots produced 2.1 times the tokens per second of 4. Each slot holds a 6,144-token context,
 * enough for a 1,500-character chunk, the prompt and a 3,072-token reply.
 */
export function modelParallelism(){
  const configured=Number(process.env.EVERYWORD_PARALLEL);
  if(Number.isInteger(configured)&&configured>=1&&configured<=64)return configured;
  const gigabytes=totalmem()/2**30;
  return gigabytes>=48?16:gigabytes>=24?8:4;
}
const SLOT_CONTEXT=6144;
const cacheRoot=()=>process.env.EVERYWORD_CACHE_DIR??join(homedir(),'.cache/everyword');
export const modelPath=(model=qualityModel())=>join(cacheRoot(),'models',model.directory,'model.gguf');

export function llamaExecutable(){
  const binary=process.env.EVERYWORD_LLAMA_SERVER??'llama-server';
  // Some CUDA builds initialize a GPU even for --version. A busy GPU must not
  // make an installed executable look missing. Inference keeps its normal env.
  // The first run of a new binary can take longer while macOS verifies it.
  const probe=spawnSync(binary,['--version'],{stdio:'ignore',timeout:60000,env:{...process.env,CUDA_VISIBLE_DEVICES:''}});
  if(probe.status!==0)throw Object.assign(new Error('Install llama-server from https://github.com/ggml-org/llama.cpp, then run npm run setup. Or use --engine fast for the smaller offline engine.'),{userFacing:true});
  return binary;
}

export async function prepareQualityModel(onProgress=()=>{},signal){
  const model=qualityModel(),path=modelPath(model);
  // Successfully verified downloads have this exact name; interrupted downloads do not.
  if((await stat(path).catch(()=>null))?.size===model.size)return path;
  await mkdir(dirname(path),{recursive:true});
  const partial=path+'.partial';
  const url=`https://huggingface.co/${model.repository}/resolve/${model.revision}/${model.file}?download=true`;
  onProgress({model:model.name,phase:'downloading',percent:0});
  const response=await fetch(url,{signal});
  if(!response.ok||!response.body)throw Object.assign(new Error('Could not download the local translation model. Check the connection and retry.'),{userFacing:true});
  const hash=createHash('sha256');let received=0,last=-1;
  const monitor=new Transform({transform(chunk,encoding,done){
    received+=chunk.length;hash.update(chunk);
    if(received>model.size){done(new Error('Invalid model download size.'));return;}
    const percent=Math.floor(received/model.size*100);
    if(percent!==last){last=percent;onProgress({model:model.name,phase:'downloading',percent});}
    done(null,chunk);
  }});
  try{
    await pipeline(response.body,monitor,createWriteStream(partial),{signal});
    if(received!==model.size||hash.digest('hex')!==model.hash)throw new Error('The model download failed its integrity check. Retry setup.');
    await rename(partial,path);return path;
  }catch(error){await unlink(partial).catch(()=>{});throw error;}
}

export async function verifyQualityDownload(path,model=qualityModel()){
  const hash=createHash('sha256');for await(const chunk of createReadStream(path))hash.update(chunk);
  if(hash.digest('hex')!==model.hash)throw new Error('Invalid translation model checksum.');
}

async function freePort(){
  const socket=createServer();await new Promise((resolve,reject)=>{socket.once('error',reject);socket.listen(0,'127.0.0.1',resolve);});
  const port=socket.address().port;await new Promise(resolve=>socket.close(resolve));return port;
}

/** Own one resident loopback process; connecting to another runner never gives ownership. */
export function modelRuntime({baseURL}={}){
  const model=baseURL?EXTERNAL_MODEL:qualityModel();
  let child,startPromise,url=baseURL,ready=false,loading=null,stopped=false;
  const controller=new AbortController();
  async function start(){
    if(stopped)throw new Error('Local model runtime is closed.');
    if(startPromise)return startPromise;
    startPromise=(async()=>{
      if(!url){
        const binary=llamaExecutable();
        const path=await prepareQualityModel(progress=>{loading=progress;},controller.signal);
        controller.signal.throwIfAborted();
        loading={model:model.name,phase:'loading'};
        const port=await freePort();url=`http://127.0.0.1:${port}/v1`;
        child=spawn(binary,['--model',path,'--host','127.0.0.1','--port',String(port),'--ctx-size',String(SLOT_CONTEXT*modelParallelism()),'--parallel',String(modelParallelism()),'--gpu-layers','99','--threads','8','--no-context-shift','--log-disable'],{stdio:'ignore'});
        const owned=child;
        owned.on('error',()=>{if(child===owned)ready=false;});
        owned.on('exit',()=>{if(child===owned){ready=false;startPromise=undefined;url=undefined;}});
      }
      const endpoint=new URL(url);
      if(!['127.0.0.1','localhost','[::1]'].includes(endpoint.hostname)||!['http:','https:'].includes(endpoint.protocol)||endpoint.username||endpoint.password)throw new TypeError('Use a loopback local model URL.');
      for(let attempt=0;attempt<240;attempt++){
        controller.signal.throwIfAborted();
        if(child&&(child.exitCode!==null||child.signalCode!==null))throw Object.assign(new Error('llama-server exited before loading the translation model. Check available memory, update llama-server, set EVERYWORD_QUALITY_MODEL=7b for the smaller model, or use --local-url with a running server.'),{userFacing:true});
        try{
          const response=await fetch(new URL('/health',endpoint),{signal:AbortSignal.any([controller.signal,AbortSignal.timeout(1000)])});
          if(response.ok){ready=true;loading=null;return url;}
        }catch{}
        await delay(250,undefined,{signal:controller.signal});
      }
      throw Object.assign(new Error('The local model did not become ready. Check the llama-server health endpoint and retry.'),{userFacing:true});
    })().catch(error=>{loading=null;child?.kill();startPromise=undefined;if(!baseURL)url=undefined;throw error;});
    return startPromise;
  }
  return {start,endpoint:async()=>{await start();return url;},
    status:()=>({ready,loading,model:model.name}),
    close(){stopped=true;ready=false;loading=null;controller.abort();child?.kill();}
  };
}
