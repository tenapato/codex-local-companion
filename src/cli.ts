import { DraftTrust } from './draft-trust.js';
import { createServer, request } from 'node:http';
import { mkdir, unlink, chmod, lstat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DraftOAuth, registrations } from './draft-oauth.js';
import { Pairings, canonicalOrigin } from './pairing.js';
import { Jobs } from './jobs.js';
import { Runtime, prepareProfile } from './runtime.js';
import { createHttp, jsonBody, send } from './http.js';
import { Failure } from './errors.js';
import { networkConfig } from './network.js';
const root=resolve(fileURLToPath(new URL('../..',import.meta.url)));
const state=resolve(process.env.CLC_STATE??join(root,'.state'));
const socket=join(state,'owner.sock');
const [command='help',...args]=process.argv.slice(2);
async function owner(action:string,body:unknown={}){
  return new Promise<any>((yes,no)=>{
    const req=request({socketPath:socket,path:`/${action}`,method:'POST',headers:{'content-type':'application/json'},timeout:20000},res=>{
      let text='';res.setEncoding('utf8');res.on('data',c=>text+=c);res.on('end',()=>{
        try{const v=JSON.parse(text);res.statusCode===200?yes(v):no(new Failure(v.error?.code??'owner_error'));}catch{no(new Failure('owner_error'));}
      });
    });req.on('error',()=>no(new Failure('companion_not_running')));req.on('timeout',()=>req.destroy());req.end(JSON.stringify(body));
  });
}
async function start(){
  const network=networkConfig();
  const clients = network.draftMcp ? registrations(process.env) : [];
  process.umask(0o077);
  const profile=await prepareProfile(state);
  // Never unlink an active owner socket. A leftover socket requires an explicit owner cleanup.
  try{await lstat(socket);throw new Failure('owner_socket_exists');}catch(e:any){if(e.code!=='ENOENT')throw e;}
  const runtime=new Runtime(profile,process.env.CLC_CODEX_BIN??'codex');await runtime.start();
  const trust = network.publicOrigin ? new DraftTrust(state, network.publicOrigin) : undefined;
  const pairings=new Pairings(Date.now, trust);const jobs=new Jobs((v,s)=>runtime.generate(v,s));
  const port=Number(process.env.CLC_PORT??43127);
  if(!Number.isInteger(port)||port<1024||port>65535)throw new Failure('invalid_port');
  // Allow OAuth discovery during first-time setup. No client can link until registered.
  const oauth = network.draftMcp && network.publicOrigin ? new DraftOAuth(network.publicOrigin,clients,grant=>pairings.returns.disconnectGrant(grant)) : undefined;
  const http=createHttp(runtime,pairings,jobs,port,root,network,oauth);
  const admin=createServer(async(req,res)=>{
    try{
      const b=await jsonBody(req);let value:unknown;
      switch(req.url){
        case '/trust':
          if (!trust) throw new Failure('public_origin_required');
          value = trust.approve(canonicalOrigin(b.origin), b.publicKey); break;
        case '/trusted': value = trust?.current() ?? null; break;
        case '/untrust':
          trust?.clear();
          for (const s of pairings.list()) if (s.trustedDraft) { jobs.revoke(s.id); pairings.revoke(s.id); }
          value = { revoked: true }; break;
        case '/pair':
          if (b.returnsOnly && !network.draftMcp) throw new Failure('draft_returns_disabled');
          value=pairings.issue(b.origin,b.name,b.accountAdmin===true,b.returnsOnly===true);break;
        case '/link':
        case '/unlink':
          if (!oauth) throw new Failure('connector_not_configured');
          value=oauth.owner(req.url==='/link'?'link':'unlink',b.provider);break;
        case '/list':value=pairings.list();break;
        case '/revoke':jobs.revoke(b.id);value={revoked:pairings.revoke(b.id)};break;
        case '/login':value=await runtime.login();break;
        case '/status':value=await runtime.status();break;
        case '/logout':for(const s of pairings.list())jobs.revoke(s.id);await runtime.logout();value={};break;
        default:throw new Failure('not_found',404);
      }send(res,200,value);
    }catch(e){send(res,400,{error:{code:e instanceof Failure?e.code:'owner_error'}});}
  });
  const cleanup=async()=>{jobs.cancelAll();http.closeAllConnections();http.close();admin.close();await runtime.close();await unlink(socket).catch(()=>{});};
  try{
    await new Promise<void>((ok,no)=>{admin.once('error',no);admin.listen(socket,()=>ok());});await chmod(socket,0o600);
    await new Promise<void>((ok,no)=>{http.once('error',no);http.listen(port,network.bind,()=>ok());});
  }catch(e){await cleanup();throw e;}
  console.log(`Codex Local Companion: ${network.publicOrigin??`http://127.0.0.1:${port}`}/demo`);
  if(network.publicOrigin)console.log('Remote HTTPS mode: public demo; API requests still require origin-bound pairing. Cloudflare Access is not configured by this service.');
  console.log(`Runtime ${runtime.version}; inference ${runtime.inferenceEnabled?'enabled':'blocked: runtime not verified'}. Pair using the owner CLI.`);
  const shutdown=()=>{void cleanup().finally(()=>process.exit(0));};process.once('SIGINT',shutdown);process.once('SIGTERM',shutdown);
}
try{
  if(command==='start')await start();
  else if(command==='trust'||command==='trusted'||command==='untrust'){
    console.log(JSON.stringify(await owner(command,{origin:args[0], publicKey:args[1]})));
  }else if(command==='pair'){
    const [origin,name='Browser app']=args.filter(a=>a!=='--account-admin' && a!=='--returns-only');
    const r=await owner('pair',{origin,name,accountAdmin:args.includes('--account-admin'),returnsOnly:args.includes('--returns-only')});
    console.log(`Origin: ${r.origin}\nSingle-use pairing code (expires in 120 seconds): ${r.code}`);
  }else if(command==='link'||command==='unlink'){
    console.log(JSON.stringify(await owner(command,{provider:args[0]}),null,2));
  }else if(command==='pairings')console.log(JSON.stringify(await owner('list'),null,2));
  else if(command==='revoke')console.log(JSON.stringify(await owner('revoke',{id:args[0]})));
  else if(['login','logout','status'].includes(command))console.log(JSON.stringify(await owner(command),null,2));
  else console.log('Commands: start | trust ORIGIN PUBLIC_KEY | trusted | untrust | pair ORIGIN [NAME] [--account-admin | --returns-only] | link PROVIDER | unlink PROVIDER | pairings | revoke ID | login | logout | status');
}catch(e){console.error(e instanceof Failure?e.code:'startup_failed');process.exitCode=1;}
