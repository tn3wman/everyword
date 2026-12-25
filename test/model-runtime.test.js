import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {modelRuntime} from '../src/model-runtime.js';
import {mkdtemp,writeFile,chmod,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';

test('checking an installed CUDA executable does not require GPU availability',async t=>{
  const root=await mkdtemp(join(tmpdir(),'everyword-runtime-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const binary=join(root,'llama-server');
  await writeFile(binary,'#!/bin/sh\n[ "$1" = "--version" ] && [ "${CUDA_VISIBLE_DEVICES-unset}" = "" ]\n');
  await chmod(binary,0o755);
  const child=spawnSync(process.execPath,['--input-type=module','-e',"import {llamaExecutable} from './src/model-runtime.js'; console.log(llamaExecutable()); console.log(process.env.CUDA_VISIBLE_DEVICES);"],{encoding:'utf8',env:{...process.env,EVERYWORD_LLAMA_SERVER:binary,CUDA_VISIBLE_DEVICES:'0'}});
  assert.equal(child.status,0,child.stderr);
  assert.deepEqual(child.stdout.trim().split('\n'),[binary,'0']);
});

test('a connected local runner is usable but never owned or stopped by the wrapper',async t=>{
  const server=createServer((req,res)=>{res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({status:'ok'}));});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const baseURL=`http://127.0.0.1:${server.address().port}/v1`;
  const runtime=modelRuntime({baseURL});
  assert.equal(await runtime.endpoint(),baseURL);assert.equal(runtime.status().ready,true);
  runtime.close();assert.equal(runtime.status().ready,false);
  assert.equal((await fetch(baseURL+'/health')).status,200);
  await assert.rejects(runtime.start(),/closed/);
});

test('runtime rejects nonlocal or credential-bearing endpoints before making requests',async()=>{
  for(const baseURL of ['https://example.com/v1','http://user:pass@127.0.0.1:1234/v1']){
    const runtime=modelRuntime({baseURL});
    await assert.rejects(runtime.start(),/loopback/);runtime.close();
  }
});

test('catalog callers see why an installed local runner failed to start', async t=>{
  const root=await mkdtemp(join(tmpdir(),'everyword-start-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const binary=join(root,'llama-server');
  await writeFile(binary,'#!/bin/sh\n[ "$1" = "--version" ] || exit 1\n');
  await chmod(binary,0o755);
  const {mkdir,truncate}=await import('node:fs/promises');
  const {QUALITY_MODELS}=await import('../src/model-runtime.js');
  const directory=join(root,'models/hy-mt3-7b-q8');
  await mkdir(directory,{recursive:true});
  const file=join(directory,'model.gguf');
  await writeFile(file,'');
  await truncate(file,QUALITY_MODELS['7b'].size);
  const child=spawnSync(process.execPath,['--input-type=module','-e',`
    import {createEngine} from './src/core.js';
    import {localQualityProvider} from './src/local-quality.js';
    const provider=localQualityProvider();
    try {
      const result=await createEngine({provider}).translate([{id:'a',source:'Save'}],{locale:'fr'});
      console.log(JSON.stringify(result[0]));
    } finally {provider.close();}
  `],{encoding:'utf8',env:{...process.env,EVERYWORD_LLAMA_SERVER:binary,EVERYWORD_CACHE_DIR:root,EVERYWORD_QUALITY_MODEL:'7b'}});
  assert.equal(child.status,0,child.stderr);
  const result=JSON.parse(child.stdout);
  assert.equal(result.status,'error');
  assert.match(result.reason,/llama-server/);
});

test('the model choice can be set, and an unknown one is refused', async t=>{
  const {QUALITY_MODELS,qualityModel}=await import('../src/model-runtime.js');
  const previous=process.env.EVERYWORD_QUALITY_MODEL;
  t.after(()=>{if(previous===undefined)delete process.env.EVERYWORD_QUALITY_MODEL;else process.env.EVERYWORD_QUALITY_MODEL=previous;});
  process.env.EVERYWORD_QUALITY_MODEL='30b';assert.equal(qualityModel(),QUALITY_MODELS['30b']);
  process.env.EVERYWORD_QUALITY_MODEL='2b';assert.throws(qualityModel,/30b or 7b/);
});

test('an external runner never shares the managed model cache, and doctor reports a bad model choice',async t=>{
  const {localQualityProvider}=await import('../src/local-quality.js');
  const {doctorProject}=await import('../src/storage.js');
  const {initializeProject}=await import('../src/project.js');
  const previous=process.env.EVERYWORD_QUALITY_MODEL;
  t.after(()=>{if(previous===undefined)delete process.env.EVERYWORD_QUALITY_MODEL;else process.env.EVERYWORD_QUALITY_MODEL=previous;});
  process.env.EVERYWORD_QUALITY_MODEL='7b';
  const managed=localQualityProvider(),external=localQualityProvider({baseURL:'http://127.0.0.1:8080/v1'});
  assert.notEqual(managed.cacheKey(),external.cacheKey());managed.close();external.close();
  const root=await mkdtemp(join(tmpdir(),'everyword-doctor-'));t.after(()=>rm(root,{recursive:true,force:true}));
  await initializeProject(root,{storage:'memory'});
  process.env.EVERYWORD_QUALITY_MODEL='2b';
  const runner=localQualityProvider({baseURL:'http://127.0.0.1:8080/v1'});assert.equal(runner.status().model,'external local model');runner.close();
  const check=(await doctorProject(root)).checks.find(({name})=>name==='model');
  assert.equal(check.ok,false);assert.match(check.message,/30b or 7b/);
});
