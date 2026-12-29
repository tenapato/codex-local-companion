import test from 'node:test';
import assert from 'node:assert/strict';
import { CompanionClient } from '../client/index.js';
test('browser client restricts endpoints, sends authenticated POST reads and revokes on disconnect',async()=>{
  for(const url of ['https://localhost:43127','http://example.com','http://user@localhost','http://127.0.0.1/path'])assert.throws(()=>new CompanionClient(url));
  const original=globalThis.fetch;const calls:{url:string,init:RequestInit}[]=[];
  globalThis.fetch=(async(url,init)=>{
    calls.push({url:String(url),init:init!});
    if(String(url).endsWith('/pair'))return Response.json({token:'test-token',session:{id:'s',origin:'http://127.0.0.1:43127'}});
    return Response.json({authenticated:false});
  }) as typeof fetch;
  try{
    const c=new CompanionClient();await c.pair('synthetic-code');await c.status();await c.disconnect();
    assert.equal(calls[0].init.credentials,'omit');assert.equal(calls[0].init.cache,'no-store');assert.equal(calls[0].init.redirect,'error');
    assert.equal(calls[1].init.method,'POST');assert.equal((calls[1].init.headers as any).Authorization,'Bearer test-token');
    assert.equal(calls[2].init.method,'DELETE');
    await c.status();assert.equal((calls[3].init.headers as any).Authorization,undefined);
  }finally{globalThis.fetch=original;}
});
test('browser cancellation requests DELETE and pre-aborted generation submits nothing',async()=>{
  const original=globalThis.fetch;const calls:string[]=[];const controller=new AbortController();
  globalThis.fetch=(async(url,init)=>{
    calls.push(`${init?.method} ${new URL(String(url)).pathname}`);
    if(String(url).endsWith('/pair'))return Response.json({token:'test-token',session:{id:'s'}});
    if(String(url).endsWith('/jobs'))return Response.json({id:'job',state:'running'});
    if(init?.method==='POST'){setImmediate(()=>controller.abort());return Response.json({id:'job',state:'running'});}
    return Response.json({id:'job',state:'cancelled'});
  }) as typeof fetch;
  try{
    const c=new CompanionClient();await c.pair('synthetic');
    const options={instructions:'synthetic',messages:[{role:'user' as const,content:'synthetic'}],model:'m',effort:'low',signal:controller.signal};
    await assert.rejects(c.generate(options),(e:any)=>e.name==='AbortError');
    assert.ok(calls.includes('DELETE /v1/jobs/job'));
    const count=calls.length;await assert.rejects(c.generate(options),(e:any)=>e.name==='AbortError');assert.equal(calls.length,count);
  }finally{globalThis.fetch=original;}
});
test('remote client requires explicit HTTPS transport and keeps authentication in its pairing token',async()=>{
  const origin='https://codex.example.com';
  assert.throws(()=>new CompanionClient(origin));
  for(const value of ['http://codex.example.com','https://user@codex.example.com','https://codex.example.com/path','https://127.0.0.1']){
    assert.throws(()=>new CompanionClient(value,{transport:'remote-https'}));
  }
  const original=globalThis.fetch; const calls:RequestInit[]=[];
  globalThis.fetch=(async(url,init)=>{
    assert.ok(String(url).startsWith(origin+'/v1/'));calls.push(init!);
    return Response.json(String(url).endsWith('/pair')?{token:'remote-token',session:{id:'remote-session'}}:{authenticated:false});
  }) as typeof fetch;
  try{
    const client=new CompanionClient(origin,{transport:'remote-https'});await client.pair('synthetic');await client.status();
    assert.equal(calls[0].credentials,'omit'); assert.equal(calls[0].redirect,'error');
    assert.equal((calls[1].headers as Record<string,string>).Authorization,'Bearer remote-token');
  }finally{globalThis.fetch=original;}
});

test('sharing sends reviewed changes to the paired companion only',async(t)=>{
 const base='https://companion.example.com';
 const client=new CompanionClient(base,{transport:'remote-https'});
 const urls:string[]=[];
 const mock=t.mock.method(globalThis,'fetch',async(url:string,init:RequestInit)=>{
   urls.push(url);
   if(url===base+'/v1/pair')return Response.json({token:'pairing',session:{returnsOnly:true}});
   assert.deepEqual(JSON.parse(String(init.body)),{provider:'gemini',changes:'Faster search'});
   assert.equal(init.redirect,'error');
   assert.equal(init.credentials,'omit');
   return Response.json({id:'a'.repeat(36),expiresAt:Date.now()+600000});
 });
 await assert.rejects(client.shareRelease('gemini','test'),/remote_pairing_required/);
 await client.pair('synthetic');
 await assert.rejects(client.shareRelease('gemini',' '),/invalid_input/);
 await client.shareRelease('gemini','Faster search');
 assert.deepEqual(urls,[base+'/v1/pair',base+'/v1/releases']);
 mock.mock.restore();
});
