import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createDataGateway } from './supabase/functions/one-way-data/handler.js';
import { supabase } from './lib/server-api.js';

const token=randomBytes(48).toString('base64url');
const tokenHash=createHash('sha256').update(token).digest('hex');
const request=(path,options={})=>new Request('https://project.supabase.co/functions/v1/one-way-data/'+path,{...options,headers:{'x-oneway-backend-token':token,...options.headers}});
const base={tokenHash,projectUrl:'https://project.supabase.co',serviceKey:'sb_secret_synthetic_backend'};

test('gateway denies missing or incorrect credentials without database calls',async()=>{
  let calls=0;const gateway=createDataGateway({...base,fetchImpl:async()=>{calls++;return new Response('[]');}});
  assert.equal((await gateway(new Request('https://project.supabase.co/functions/v1/one-way-data/leads'))).status,401);
  assert.equal((await gateway(request('leads',{headers:{'x-oneway-backend-token':'x'.repeat(64)}}))).status,401);
  assert.equal(calls,0);
});
test('gateway excludes existing bridge tables, arbitrary RPCs, schemas and browser access',async()=>{
  let calls=0;const gateway=createDataGateway({...base,fetchImpl:async()=>{calls++;return new Response('[]');}});
  for(const path of ['bridge_tasks','bridge_results','supervisor_reports','supervisor_reviews','rpc/current_profile_role','auth/users','leads/bridge_tasks'])assert.equal((await gateway(request(path))).status,404,path);
  assert.equal((await gateway(request('leads',{headers:{origin:'https://example.com'}}))).status,403);
  assert.equal((await gateway(request('leads',{method:'PUT'}))).status,405);
  assert.equal(calls,0);
});
test('gateway forwards approved resources with internal credentials and strips caller headers',async()=>{
  let forwarded;const gateway=createDataGateway({...base,fetchImpl:async(url,options)=>{forwarded={url,...options};return Response.json([{id:'synthetic'}],{headers:{'content-range':'0-0/1','x-private':'hidden'}});}});
  const response=await gateway(request('campaigns?select=id&limit=1',{headers:{'accept-profile':'auth','authorization':'attacker','prefer':'return=representation'}}));
  assert.equal(response.status,200);assert.equal(forwarded.url,'https://project.supabase.co/rest/v1/campaigns?select=id&limit=1');
  assert.equal(forwarded.headers.get('apikey'),base.serviceKey);assert.equal(forwarded.headers.get('authorization'),null);
  assert.equal(forwarded.headers.get('accept-profile'),null);assert.equal(forwarded.headers.get('x-oneway-backend-token'),null);
  assert.equal(response.headers.get('x-private'),null);assert.equal(response.headers.get('content-range'),'0-0/1');
  assert.ok(!(await response.text()).includes(base.serviceKey));
});
test('gateway preserves database errors, validates body limits and isolates connection errors',async()=>{
  const gateway=createDataGateway({...base,fetchImpl:async()=>Response.json({message:'duplicate'},{status:409})});
  assert.equal((await gateway(request('leads',{method:'POST',body:'{}'}))).status,409);
  assert.equal((await gateway(request('leads',{method:'POST',body:'x'.repeat(131073)}))).status,413);
  const failed=createDataGateway({...base,fetchImpl:async()=>{throw Error('sensitive internal detail');}});
  const response=await failed(request('leads'));assert.equal(response.status,502);assert.ok(!(await response.text()).includes('sensitive'));
});
test('server uses the authenticated gateway without requiring or forwarding a project secret',async()=>{
  const saved={fetch:globalThis.fetch,url:process.env.SUPABASE_URL,key:process.env.SUPABASE_SECRET_KEY,gateway:process.env.SUPABASE_GATEWAY_TOKEN};
  process.env.SUPABASE_URL='https://project.supabase.co';delete process.env.SUPABASE_SECRET_KEY;process.env.SUPABASE_GATEWAY_TOKEN=token;
  let sent;globalThis.fetch=async(url,options)=>{sent={url,...options};return Response.json([]);};
  try {await supabase('campaigns?select=id');assert.equal(sent.url,'https://project.supabase.co/functions/v1/one-way-data/campaigns?select=id');assert.equal(sent.headers['x-oneway-backend-token'],token);assert.equal(sent.headers.apikey,undefined);assert.equal(sent.headers.authorization,undefined);}
  finally{globalThis.fetch=saved.fetch;for(const [env,key] of [['SUPABASE_URL','url'],['SUPABASE_SECRET_KEY','key'],['SUPABASE_GATEWAY_TOKEN','gateway']]){if(saved[key]===undefined)delete process.env[env];else process.env[env]=saved[key];}}
});
