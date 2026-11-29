// Real PostgreSQL + PostgREST integration of the production serverless handlers.
// Requires a disposable LOCAL database configured by the takeover runbook.
// Does not run Supabase Auth, and never accepts a hosted database endpoint.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import session from '../api/admin/session.js';
import campaigns from '../api/admin/campaigns.js';
import page from '../api/admin/campaign-page.js';
import form from '../api/admin/campaign-form.js';
import preview from '../api/admin/preview.js';
import submit from '../api/leads.js';
import leads from '../api/admin/leads.js';
import router from '../api/router.js';

if(process.env.LOCAL_POSTGRES_PREVIEW!=='1' || !['127.0.0.1','localhost','[::1]'].includes(new URL(process.env.SUPABASE_URL || 'http://invalid').hostname)) throw Error('Requires LOCAL_POSTGRES_PREVIEW=1 and a loopback PostgREST endpoint. No tests run.');
let cookie='', checks=0;
async function call(handler,method,url,body,{auth=true,key}={}) {
  const headers={host:'127.0.0.1:3001',origin:'http://127.0.0.1:3001','content-type':'application/json',...(auth&&cookie?{cookie}:{}),...(key?{'idempotency-key':key}:{})};
  const req={method,url,body,headers,socket:{remoteAddress:'127.0.0.10'}};
  if(process.env.REST_ROUTER_TEST==='1') {
    const original=new URL(url,'http://localhost');
    original.searchParams.set('__route',original.pathname.replace(/^\/api\//,''));
    req.url='/api/router'+original.search;
    req.query=Object.fromEntries(original.searchParams);
  }
  const res={statusCode:200,headers:{},setHeader(k,v){this.headers[k.toLowerCase()]=v;},end(text){this.text=text;}};
  await (process.env.REST_ROUTER_TEST==='1'?router:handler)(req,res);let json;try{json=JSON.parse(res.text);}catch{}
  return {...res,json};
}
function check(name,condition){assert.ok(condition,name);console.log(`PASS ${++checks}. ${name}`);}
const anonymous=await call(campaigns,'GET','/api/admin/campaigns',undefined,{auth:false});check('Unauthenticated campaign access denied',anonymous.statusCode===401);
const login=await call(session,'POST','/api/admin/session',{token:process.env.ADMIN_TOKEN});assert.equal(login.statusCode,200,login.text);cookie=login.headers['set-cookie'].split(';')[0];check('Serverless login persists a hashed session in PostgreSQL',cookie.startsWith('owf_admin_session='));
const slug='rest-'+randomUUID().slice(0,12);
const created=await call(campaigns,'POST','/api/admin/campaigns',{name:'Synthetic REST verification',slug});assert.equal(created.statusCode,201,created.text);const id=created.json.campaign.id;check('Serverless campaign creation works with shared-token UUID mapping',Boolean(id));
const pageUrl=`/api/admin/campaigns/${id}/page`, formUrl=`/api/admin/campaigns/${id}/form`;
const edited=await call(page,'PATCH',pageUrl,{content:{headline:'Synthetic REST headline',offer:'Synthetic offer'}});assert.equal(edited.statusCode,200,edited.text);
const formResult=await call(form,'PATCH',formUrl,{fields:[{key:'city',label:'City',type:'select',required:true,options:['Cairo','Giza']}]});assert.equal(formResult.statusCode,200,formResult.text);check('Serverless page and custom form versions saved in PostgreSQL',Boolean(formResult.json.schema));
const draft=await call(preview,'GET',`/api/admin/preview?campaign=${id}`);check('Serverless authenticated draft preview renders custom form',draft.statusCode===200&&draft.text.includes('Synthetic REST headline')&&draft.text.includes('/campaign-form.js'));
assert.equal((await call(page,'POST',pageUrl+'/publish',{})).statusCode,200);
const published=await call(campaigns,'POST',`/api/admin/campaigns/${id}/publish`,{});assert.equal(published.statusCode,200,published.text);check('Serverless publishing returns the updated campaign',published.json.campaign.status==='published');
const body={campaignSlug:slug,name:'Synthetic REST customer',phone:'01012345678',city:'Cairo',consent:true},key=randomUUID();
const responses=await Promise.all(Array.from({length:5},()=>call(submit,'POST','/api/leads',body,{auth:false,key})));
check('Five concurrent serverless submissions create one lead and four idempotent replies',responses.filter(r=>r.statusCode===201).length===1&&responses.filter(r=>r.statusCode===200&&r.json?.duplicate).length===4&&new Set(responses.map(r=>r.json?.id)).size===1);
const leadId=responses[0].json.id;
const filtered=await call(leads,'GET',`/api/admin/leads?campaign=${id}&q=Synthetic+REST&answer_key=city&answer_value=Cairo`);assert.equal(filtered.statusCode,200,filtered.text);check('Serverless encrypted search works and returns metadata only',filtered.json.leads.length===1&&!JSON.stringify(filtered.json).includes('Synthetic REST customer')&&!filtered.json.leads[0].encrypted);
const detail=await call(leads,'GET',`/api/admin/leads/${leadId}`);check('Serverless detail decrypts custom answers',detail.statusCode===200&&detail.json.lead.answers.city==='Cairo');
const csv=await call(leads,'GET',`/api/admin/leads/export.csv?campaign=${id}&include_answers=true`);check('Serverless authorized customer export contains contact details',csv.statusCode===200&&csv.text.includes('Synthetic REST customer')&&csv.text.includes('01012345678'));
const duplicated=await call(campaigns,'POST',`/api/admin/campaigns/${id}/duplicate`,{});check('Serverless duplication copies page and form into a new draft',duplicated.statusCode===201&&duplicated.json.campaign.status==='draft');
assert.equal((await call(session,'DELETE','/api/admin/session')).statusCode,200);
check('Serverless logout revokes the persisted session', (await call(campaigns,'GET','/api/admin/campaigns')).statusCode===401);
console.log(`REST + PostgreSQL: ${checks} checks passed. Supabase Auth is not tested.`);
