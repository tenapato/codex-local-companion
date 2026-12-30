import { DraftTrust } from '../src/draft-trust.js';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DraftOAuth, registrations } from '../src/draft-oauth.js';
import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { createHttp } from '../src/http.js';
import { Pairings } from '../src/pairing.js';
import { Jobs } from '../src/jobs.js';
import { input } from '../src/validation.js';

const port=43127, host=`127.0.0.1:${port}`, origin='https://client.example';
async function setup(publicOrigin?:string, draftMcp=false,oauth?:DraftOAuth,trust?:DraftTrust) {
  const pairings=new Pairings(Date.now,trust); const code=pairings.issue(origin,'client'); const {token}=pairings.redeem(origin,code.code);
  const runtime:any={control:{request:async()=>({})},status:async()=>({ok:true})};
  const jobs=new Jobs(async(v)=>({text:v.messages[0].content}));
  const server=createHttp(runtime,pairings,jobs,port,process.cwd(),{publicOrigin,draftMcp},oauth);
  try { await new Promise<void>((yes,no)=>{server.once('error',no);server.listen(0,'127.0.0.1',yes);}); }
  catch(e) { server.close(); throw e; }
  const address=server.address() as any; const base=`http://127.0.0.1:${address.port}`;
  const req=(path:string,init:{method?:string;headers?:Record<string,string>;body?:string}={})=>new Promise<any>((resolve,reject)=>{
    const req=httpRequest(base+path,{method:init.method??'GET',headers:{host,...init.headers}},res=>{
      const chunks:Buffer[]=[];res.on('data',c=>chunks.push(c));res.on('end',()=>resolve({status:res.statusCode,headers:{get:(name:string)=>res.headers[name.toLowerCase()]??null},text:async()=>Buffer.concat(chunks).toString(),json:async()=>JSON.parse(Buffer.concat(chunks).toString())}));
    }); req.on('error',reject); if(init.body)req.write(init.body); req.end();
  });
  return {server,req,token,jobs,pairings};
}
test('HTTP rejects untrusted Host, origin, CORS and preflight methods',async(t)=>{
  let ctx; try { ctx=await setup(); } catch(e:any) { if(e.code==='EPERM'){t.skip('sandbox does not permit loopback listeners');return;} throw e; }
  const {server,req}=ctx;
  try {
    for(const asset of ['/demo','/demo/demo.js','/demo/style.css','/client/index.js'])assert.equal((await req(asset)).status,200);
    assert.equal((await req('/demo',{headers:{'sec-fetch-site':'cross-site'}})).status,403);
    const badHost=await req('/v1/status',{headers:{host:'evil.example:43127',origin}});
    assert.equal(badHost.status,403);
    assert.equal((await req('/v1/status',{headers:{origin:'https://unpaired.example'}})).status,403);
    assert.equal((await req('/v1/status',{headers:{origin,authorization:'Bearer bogus'}})).status,401);
    const pre=await req('/v1/status',{method:'OPTIONS',headers:{origin,'access-control-request-method':'PUT'}});
    assert.equal(pre.status,403);
    const cors=await req('/v1/status',{method:'OPTIONS',headers:{origin,'access-control-request-method':'GET'}});
    assert.equal(cors.status,204); assert.equal(cors.headers.get('access-control-allow-origin'),origin);
    const proxy=await req('/v1/status',{headers:{origin,'x-forwarded-host':'127.0.0.1'}}); assert.equal(proxy.status,403);
  } finally {server.closeAllConnections(); server.close(); await once(server,'close');}
});
test('remote HTTPS mode serves a public demo while pairing and inference remain protected',async(t)=>{
  const publicOrigin='https://codex.example.com';
  let ctx; try {ctx=await setup(publicOrigin);} catch(e:any){if(e.code==='EPERM'){t.skip('sandbox does not permit loopback listeners');return;}throw e;}
  const {server,req,pairings}=ctx;
  const proxy={host:'codex.example.com','x-forwarded-for':'192.0.2.1','x-forwarded-proto':'https','x-forwarded-host':'codex.example.com'};
  try{
    assert.equal((await req('/',{headers:proxy})).status,200);
    assert.equal((await req('/demo',{headers:{...proxy,'sec-fetch-site':'cross-site','sec-fetch-mode':'navigate'}})).status,200);
    assert.equal((await req('/demo/demo.js',{headers:{...proxy,'sec-fetch-site':'cross-site','sec-fetch-mode':'no-cors'}})).status,403);
    assert.equal((await req('/v1/status',{headers:{...proxy,host:'attacker.example'}})).status,403);
    assert.equal((await req('/v1/status',{headers:proxy})).status,403);
    const code=pairings.issue(publicOrigin,'remote demo');
    const pre=await req('/v1/pair',{method:'OPTIONS',headers:{...proxy,origin:publicOrigin,'access-control-request-method':'POST','access-control-request-headers':'content-type'}});
    assert.equal(pre.status,204); assert.equal(pre.headers.get('access-control-allow-origin'),publicOrigin);
    const json={...proxy,origin:publicOrigin,'content-type':'application/json'};
    assert.equal((await req('/v1/jobs',{method:'POST',headers:json,body:'{}'})).status,401);
    const paired=await req('/v1/pair',{method:'POST',headers:json,body:JSON.stringify({code:code.code})});
    assert.equal(paired.status,200);const {token}=await paired.json();
    assert.equal((await req('/v1/pair',{method:'POST',headers:json,body:JSON.stringify({code:code.code})})).status,401);
    const auth={...json,authorization:`Bearer ${token}`};
    assert.equal((await req('/v1/status',{method:'POST',headers:auth,body:'{}'})).status,200);
    assert.equal((await req('/v1/status',{method:'POST',headers:{...auth,origin},body:'{}'})).status,401);
    assert.equal((await req('/v1/login',{method:'POST',headers:auth,body:'{}'})).status,403);
    assert.equal((await req('/v1/session',{method:'DELETE',headers:auth})).status,200);
    assert.equal((await req('/v1/status',{method:'POST',headers:auth,body:'{}'})).status,403);
  }finally{server.closeAllConnections();server.close();await once(server,'close');}
});
test('HTTP authorizes exact endpoints and keeps job access session-scoped',async(t)=>{
  let ctx; try { ctx=await setup(); } catch(e:any) { if(e.code==='EPERM'){t.skip('sandbox does not permit loopback listeners');return;} throw e; }
  const {server,req,token,pairings}=ctx;
  try {
    const auth={origin,authorization:`Bearer ${token}`};
    assert.equal((await req('/v1/status',{method:'POST',headers:{...auth,'content-type':'application/json'},body:'{}'})).status,200);
    assert.equal((await req('/v1/login',{method:'POST',headers:{...auth,'content-type':'application/json'},body:'{}'})).status,403);
    assert.equal((await req('/v1/nope',{headers:auth})).status,404);
    assert.equal((await req('/v1/status',{method:'DELETE',headers:auth})).status,404);
    const created=await req('/v1/jobs',{method:'POST',headers:{...auth,'content-type':'application/json'},body:JSON.stringify(input({instructions:'x',messages:[{role:'user',content:'private'}],model:'m',effort:'low'}))});
    assert.equal(created.status,202); const job=await created.json() as any;
    const own=await req(`/v1/jobs/${job.id}`,{headers:auth}); assert.equal(own.status,200);
    const other=await req(`/v1/jobs/${job.id}`,{headers:{origin,authorization:'Bearer other'}}); assert.equal(other.status,401);
    const second=pairings.redeem(origin,pairings.issue(origin,'another app session').code);
    assert.equal((await req(`/v1/jobs/${job.id}`,{headers:{origin,authorization:`Bearer ${second.token}`}})).status,404);
    assert.equal((await req('/v1/jobs',{method:'POST',headers:{...auth,'content-type':'application/json'},body:JSON.stringify({instructions:'x'})})).status,400);
  } finally {server.closeAllConnections(); server.close(); await once(server,'close');}
});

test('remote connector is disabled by default, bound to public Host and write-only',async()=>{
 const publicOrigin='https://companion.example.com';
 const headers={host:'companion.example.com','content-type':'application/json'};
 for (const enabled of [false,true]) {
  const {server,req,token,pairings}=await setup(publicOrigin,enabled);
  try {
   const post=(path:string,h:Record<string,string>,body:unknown={})=>req(path,{method:'POST',headers:h,body:JSON.stringify(body)});
   const auth={...headers,origin,authorization:'Bearer '+token};
   assert.equal((await post('/mcp',{...headers,host})).status,403);
   assert.equal((await post('/v1/returns',{...headers,origin})).status,401);
   if(!enabled){
    assert.equal((await post('/mcp',headers)).status,403);
    assert.equal((await post('/v1/returns',auth)).status,404);
    continue;
   }
   assert.equal((await post('/mcp',auth)).status,403);
   assert.equal((await req('/mcp',{headers})).status,405);
   const restricted=await post('/v1/pair',{...headers,origin},{code:pairings.issue(origin,'chat',false,true).code});
   const limited={...auth, authorization:'Bearer '+(await restricted.json()).token};
   for (const path of ['/v1/jobs','/v1/status','/v1/login','/v1/models']) {
     assert.equal((await post(path,limited)).status,403);
   }
   const create=await post('/v1/returns',limited);
   assert.equal(create.status,201);
   const {id,code}=await create.json();
   assert.equal((await post('/v1/returns/'+id,auth)).status,404);
   const body={jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'return_draft',arguments:{code,draft:'My draft'}}};
   const response=await post('/mcp',headers,body);
   assert.equal((await response.json()).result.isError,false);
   assert.equal(response.headers.get('access-control-allow-origin'),null);
   assert.deepEqual(await (await post('/v1/returns/'+id,limited)).json(),{draft:'My draft'});
   assert.equal((await req('/v1/session',{method:'DELETE',headers:limited})).status,200);
   const second=await (await post('/v1/returns',auth)).json();
   await req('/v1/session',{method:'DELETE',headers:auth});
   body.params.arguments.code=second.code;
   assert.equal((await (await post('/mcp',headers,body)).json()).result.isError,true);
  } finally {server.closeAllConnections();server.close();}
 }
});

test('owner consent, confidential PKCE, isolated release tools, rotation and revocation',async()=>{
 const publicOrigin='https://draft.example.com';
 const host='draft.example.com';
 const clients=registrations({
   CLC_CLAUDE_CLIENT_SECRET:'a'.repeat(40),CLC_GEMINI_CLIENT_SECRET:'b'.repeat(40),
   CLC_GEMINI_REDIRECT_URI:'https://oauth-redirect.googleusercontent.com/r/test',
 });
 const oauth=new DraftOAuth(publicOrigin,clients,grant=>pairings.returns.disconnectGrant(grant));
 const {server,req,pairings,token}=await setup(publicOrigin,true,oauth);
 const json=(path:string,auth:string,body:object={},browser=false)=>req(path,{
    method:'POST',headers:{host,'content-type':'application/json',authorization:'Bearer '+auth,...(browser?{origin}:{})},body:JSON.stringify(body)});
 const post=(path:string,fields:Record<string,string>,site=publicOrigin)=>req(path,{method:'POST',
    headers:{host,origin:site,'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams(fields).toString()});
 const endpoint='/releases/mcp';
 const rpc=async(access:string,name:string,args:object={})=>(await json(endpoint,access,{
    jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})).json();
 async function authorize(i:number) {
   const client=clients[i];
   const verifier='z'.repeat(50);
   const query=new URLSearchParams({client_id:client.id,redirect_uri:client.callback,scope:'releases',
     resource:oauth.resource,response_type:'code',state:'nonce',code_challenge_method:'S256',
     code_challenge:createHash('sha256').update(verifier).digest('base64url')});
   const path='/oauth/authorize?'+query;
   assert.equal((await req(path,{headers:{host}})).status,200);
   assert.equal((await req(path+'&state=duplicate',{headers:{host}})).status,400);
   assert.equal((await req(path.replace('S256','plain'),{headers:{host}})).status,400);
   assert.equal((await req(path.replace(encodeURIComponent(client.callback),encodeURIComponent('https://invalid.example')),{headers:{host}})).status,400);
   const pin=oauth.owner('link',client.id).ownerCode!;
   assert.equal((await post(path,{pin},'https://other.example.com')).status,403);
   assert.equal((await post(path,{pin:'wrong'})).status,403);
   const consent=await post(path,{pin});
   assert.equal(consent.status,303);
   const target=new URL(consent.headers.get('location'));
   assert.equal(target.origin+target.pathname,client.callback);
   assert.equal(target.searchParams.get('state'),'nonce');
   assert.equal((await post(path,{pin})).status,403);
   return {code:target.searchParams.get('code')!,code_verifier:verifier,redirect_uri:client.callback,
      grant_type:'authorization_code',client_id:client.id,client_secret:client.secret,resource:oauth.resource};
 }
 try{
   assert.equal((await json(endpoint,token)).status,401);
   assert.equal((await req('/.well-known/oauth-protected-resource/releases/mcp',{headers:{host}})).status,200);
   const bad=await authorize(0);
   assert.equal((await post('/oauth/token',{...bad,code_verifier:'q'.repeat(50)})).status,400);
   assert.equal((await post('/oauth/token',bad)).status,400);
   const grant=await authorize(0);
   assert.equal((await post('/oauth/token',{...grant,resource:publicOrigin+'/other'})).status,400);
   assert.notEqual((await post('/oauth/token',{...grant,client_secret:''})).status,200);
   const first=await (await post('/oauth/token',grant)).json();
   assert.ok(first.access_token && first.refresh_token);
   assert.equal((await post('/oauth/token',grant)).status,400);
   const other=await (await post('/oauth/token',await authorize(1))).json();
   const browser=pairings.redeem(origin,pairings.issue(origin,'release',false,true).code).token;
   const change={provider:'claude',changes:'Faster search'};
   assert.equal((await json('/v1/releases',token,change,true)).status,403);
   assert.equal((await json('/v1/releases',browser,{...change,credential:'ignored'},true)).status,400);
   const ticket=await (await json('/v1/releases',browser,change,true)).json();
   assert.ok(ticket.id && !ticket.code);
   assert.equal((await json('/v1/releases',browser,change,true)).status,409);
   const args={releaseId:ticket.id,draft:'Results now appear faster.'};
   const get='get_pending_release';
   assert.equal((await rpc(other.access_token,get)).result.isError,true);
   assert.equal((await rpc(first.access_token,'return_draft',args)).result.isError,true);
   const read=await rpc(first.access_token,get);
   assert.deepEqual(JSON.parse(read.result.content[0].text),{releaseId:ticket.id,changes:change.changes});
   assert.equal((await rpc(other.access_token,'return_draft',args)).result.isError,true);
   const refresh={client_id:grant.client_id,client_secret:grant.client_secret,grant_type:'refresh_token',refresh_token:first.refresh_token};
   const next=await (await post('/oauth/token',refresh)).json();
   assert.ok(next.access_token && next.refresh_token!==first.refresh_token);
   assert.equal((await post('/oauth/token',refresh)).status,400);
   assert.equal((await json(endpoint,first.access_token)).status,401);
   assert.equal((await rpc(next.access_token,'return_draft',args)).result.isError,false);
   assert.equal((await rpc(next.access_token,'return_draft',args)).result.isError,true);
   assert.equal((await rpc(next.access_token,get)).result.isError,true);
   assert.deepEqual(await (await json('/v1/returns/'+ticket.id,browser,{},true)).json(),{draft:args.draft});
   const pending=await (await json('/v1/releases',browser,change,true)).json();
   oauth.owner('unlink','claude');
   assert.equal((await json(endpoint,next.access_token)).status,401);
   assert.equal((await json('/v1/returns/'+pending.id,browser,{},true)).status,404);
   const revoke={client_id:'gemini',client_secret:clients[1].secret,token:other.refresh_token};
   assert.equal((await post('/oauth/revoke',{...revoke,client_secret:'wrong'})).status,401);
   assert.equal((await post('/oauth/revoke',revoke)).status,200);
   assert.equal((await json(endpoint,other.access_token)).status,401);
   const renewed=await (await post('/oauth/token',await authorize(0))).json();
   assert.equal((await rpc(renewed.access_token,get)).result.isError,true);
   await json('/v1/releases',browser,change,true);
   await req('/v1/session',{method:'DELETE',headers:{host,origin,authorization:'Bearer '+browser}});
   assert.equal((await rpc(renewed.access_token,get)).result.isError,true);
 }finally{server.closeAllConnections();server.close();}
});

test('Gemini setup displays only a candidate production callback and cannot grant access', async () => {
  const host = 'draft.example.com';
  const base = 'https://' + host;
  const oauth = new DraftOAuth(base, [], () => {});
  const { server, req } = await setup(base, true, oauth);
  const callback = 'https://oauth-redirect.googleusercontent.com/r/example';
  const path = (redirect: string) => '/oauth/authorize?' + new URLSearchParams({
    client_id: 'gemini', redirect_uri: redirect, state: 'private-state', response_type: 'code',
    code_challenge_method: 'S256', code_challenge: 'x'.repeat(43),
  });
  try {
    const setupPage = await req(path(callback), { headers: { host } });
    assert.equal(setupPage.status, 400);
    assert.equal(setupPage.headers.get('location'), null);
    assert.ok((await setupPage.text()).includes('CLC_GEMINI_REDIRECT_URI=' + callback));
    assert.ok(!(await setupPage.text()).includes('private-state'));
    for (const invalid of [callback + '?x=y', callback + '/..', 'https://untrusted.example/r/foo']) {
      const rejected = await req(path(invalid), { headers: { host } });
      assert.equal(rejected.status, 400);
      assert.ok(!(await rejected.text()).includes('CLC_GEMINI_REDIRECT_URI'));
      assert.throws(() => registrations({ CLC_GEMINI_CLIENT_SECRET: 'x'.repeat(40),
        CLC_GEMINI_REDIRECT_URI: invalid }), /invalid_gemini_callback/);
    }
    assert.throws(() => oauth.owner('link','gemini'), /connector_not_configured/);
    assert.equal((await req(path(callback), { method: 'POST', headers: { host, origin: base } })).status, 400);
    assert.equal((await req('/releases/mcp', { method: 'POST', headers: { host } })).status, 401);
  } finally { server.closeAllConnections(); server.close(); }
});

test('automatic pairing grants only draft endpoints on the public host',async t=>{
  const state=mkdtempSync(join(tmpdir(),'companion-'));
  t.after(()=>rmSync(state,{recursive:true,force:true}));
  const host='codex.example.com', audience='https://'+host;
  const trust=new DraftTrust(state,audience);
  const key=generateKeyPairSync('ed25519');
  trust.approve(origin,key.publicKey.export({format:'jwk'}).x!);
  const {server,req}=await setup(audience,true,undefined,trust);
  t.after(()=>{server.closeAllConnections(); server.close();});
  const headers={host,origin,'content-type':'application/json'};
  const challenge=await req('/v1/draft-challenge',{method:'POST',headers,body:'{}'});
  const {nonce}=await challenge.json();
  const code='draft1.'+nonce+'.'+sign(null,Buffer.from(['companion-draft-v1',origin,audience,nonce].join('\n')),key.privateKey).toString('base64url');
  const paired=await req('/v1/pair',{method:'POST',headers,body:JSON.stringify({code})});
  assert.equal(paired.status,200);
  const auth={...headers,authorization:'Bearer '+(await paired.json()).token};
  for(const path of ['login','logout','limits','returns','releases'])
    assert.equal((await req('/v1/'+path,{method:'POST',headers:auth,body:'{}'})).status,403);
  assert.equal((await req('/v1/status',{method:'POST',headers:auth,body:'{}'})).status,200);
  assert.equal((await req('/v1/session',{method:'DELETE',headers:auth})).status,200);
  assert.equal((await req('/v1/status',{method:'POST',headers:auth,body:'{}'})).status,401);
});
