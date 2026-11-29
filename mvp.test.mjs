import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { campaignFields, normalizeCampaignSubmission, normalizeForCampaign, usesOriginalForm } from './lib/form-submission.js';
import { ORIGINAL_FORM_FIELDS } from './lib/store.js';
import { normalizeSubmission, encrypt, supabase } from './lib/server-api.js';
import { customersCsv, queryCustomers } from './lib/customer-query.js';
import { validateFormSchema } from './api/admin/campaign-form.js';
import { loadTemplate, renderCampaignPage } from './lib/render.js';
import { queryOf } from './lib/crm.js';

const schema={fields:[{key:'city',type:'select',label:'المدينة',required:true,options:['Cairo','Giza']},{key:'area',type:'text',label:'المنطقة',required:true,showIf:{field:'city',equals:'Cairo'}}]};
const data={name:'عميل تجريبي',phone:'01012345678',city:'Giza',area:'hidden',consent:true};
test('customer query decoding preserves spaces and equals signs',()=>{
  assert.deepEqual(queryOf({url:'/api/admin/leads?q=two+words&answer_value=a%3Db'}),{q:'two words',answer_value:'a=b'});
});
test('duplicated original forms preserve the original form renderer and validator',async()=>{
  const schema={fields:ORIGINAL_FORM_FIELDS};assert.ok(usesOriginalForm(schema));
  const html=renderCampaignPage({campaign:{slug:'original-copy'},formSchema:schema,page:{content:{}}},await loadTemplate());
  assert.ok(html.includes('src="/app.js"'));assert.ok(!html.includes('src="/campaign-form.js"'));
  assert.deepEqual(await normalizeForCampaign({getCampaignBySlug:async()=>({id:'a',status:'published'}),getFormSchema:async()=>schema},{...data,campaignSlug:'original-copy'}),normalizeSubmission(data));
});
test('custom forms retain only visible declared answers and require identity/consent',()=>{
  const result=normalizeCampaignSubmission({...data,unexpected:'secret'},schema);
  assert.equal(result.value.city,'Giza');assert.equal(result.value.area,undefined);assert.equal(result.value.unexpected,undefined);
  assert.ok(normalizeCampaignSubmission({...data,consent:false},schema).error);
  assert.ok(normalizeCampaignSubmission({...data,phone:'bad'},schema).error);
  assert.equal(campaignFields(schema).filter(f=>f.key==='phone').length,1);
});
test('conditional required fields and select options are enforced server-side',()=>{
  assert.ok(normalizeCampaignSubmission({...data,city:'Cairo',area:''},schema).error);
  assert.ok(normalizeCampaignSubmission({...data,city:'invalid'},schema).error);
});
test('unknown and paused campaign submissions cannot become original leads',async()=>{
  assert.ok((await normalizeForCampaign({getCampaignBySlug:async()=>null},{...data,campaignSlug:'unknown'})).error);
  assert.ok((await normalizeForCampaign({getCampaignBySlug:async()=>({status:'paused'})},{...data,campaignSlug:'paused'})).error);
  assert.deepEqual(await normalizeForCampaign({},data),normalizeSubmission(data));
});
test('form builder rejects reserved payload and prototype keys',()=>{
  for(const key of ['campaignSlug','website','__proto__','constructor','id']) assert.ok(validateFormSchema({fields:[{key,type:'text',label:'test'}]}).error);
});
test('rendered campaigns connect custom forms, FAQ, offers and CSP-compatible colors',async()=>{
  const html=renderCampaignPage({campaign:{slug:'demo'},formSchema:schema,page:{content:{headline:'test',offer:'عرض جديد',text:'تفاصيل',buttonText:'قدّم الآن',heroImage:'/public-logo.png',faq:[{q:'سؤال',a:'إجابة'}],colors:{primary:'#123456'}}}},await loadTemplate());
  for(const text of ['/campaign-form.js','data-fields=','عرض جديد','تفاصيل','قدّم الآن','سؤال','إجابة','data-primary="#123456"'])assert.ok(html.includes(text),text);
  assert.ok(!html.includes('<style>'));
});
test('owner customer search filters encrypted records without returning answers',async()=>{
  process.env.LEADS_ENCRYPTION_KEY=randomBytes(32).toString('base64');
  const records=[{id:'one',encrypted:encrypt({...data,city:'Cairo'})},{id:'two',encrypted:encrypt({...data,name:'other',city:'Giza'})}];
  const store={listLeads:async()=>({leads:records,total:2})};
  const rows=await queryCustomers(store,{}, {q:'عميل',answer_key:'city',answer_value:'Cairo'});
  assert.equal(rows.length,1);assert.equal(rows[0].id,'one');assert.equal(rows[0].answers,undefined);assert.equal(rows[0].encrypted,undefined);
  const csv=customersCsv(await queryCustomers(store,{}, {answer_key:'city',answer_value:'Cairo'},{includeAnswers:true}));
  assert.ok(csv.includes(data.phone));assert.ok(csv.includes(data.name));
});
test('customer CSV neutralizes spreadsheet formulas including whitespace prefixes',()=>{
  const csv=customersCsv([{id:'a',answers:{name:'=HYPERLINK("bad")',city:'  +cmd'}}]);
  assert.ok(csv.includes("'=HYPERLINK"));assert.ok(csv.includes("'  +cmd"));
});
test('Supabase shared-token writes preserve nullable UUID FKs and request representations',async()=>{
  const originalFetch=globalThis.fetch, originalUrl=process.env.SUPABASE_URL, originalKey=process.env.SUPABASE_SECRET_KEY;
  process.env.SUPABASE_URL='https://example.test';process.env.SUPABASE_SECRET_KEY='sb_secret_test_only';
  let request;
  globalThis.fetch=async(url,options)=>{request={url,...options};return new Response('[]',{status:200});};
  try {
    await supabase('audit_log',{method:'POST',body:JSON.stringify({actor:'legacy-admin',details:{}})});
    assert.equal(JSON.parse(request.body).actor,null);assert.equal(JSON.parse(request.body).details.authentication,'legacy-admin');
    assert.equal(request.headers.prefer,'return=representation');
    await supabase('campaigns',{method:'POST',body:JSON.stringify({created_by:'legacy-admin'}),headers:{prefer:'return=minimal'}});
    assert.equal(JSON.parse(request.body).created_by,null);assert.equal(request.headers.prefer,'return=minimal');
  } finally {globalThis.fetch=originalFetch;if(originalUrl===undefined)delete process.env.SUPABASE_URL;else process.env.SUPABASE_URL=originalUrl;if(originalKey===undefined)delete process.env.SUPABASE_SECRET_KEY;else process.env.SUPABASE_SECRET_KEY=originalKey;}
});
