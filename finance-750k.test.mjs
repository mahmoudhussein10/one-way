import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { loadTemplate, renderCampaignPage } from './lib/render.js';
import { normalizeCampaignSubmission } from './lib/form-submission.js';
import { repaymentMarker } from './lib/crm.js';

const campaign = JSON.parse(await readFile(new URL('./campaigns/finance-750k.json', import.meta.url), 'utf8'));
const { landingPage: page, formSchema } = campaign;
const normalize = data => normalizeCampaignSubmission(data, formSchema);

test('750k offer has one application and no unrelated template terms', async () => {
  const html = renderCampaignPage({ campaign, page, formSchema }, await loadTemplate());
  assert.equal(html.match(/id="wizard"/g)?.length, 1);
  assert.match(html, /هل لديك قرض حاليًا/);
  assert.doesNotMatch(html, /creditCardHistory|كريدت كارد/);
  assert.match(html, /750,000 جنيه/);
  assert.match(html, /27,500 جنيه/);
  assert.match(html, /أكبر من 500,000/);
  assert.doesNotMatch(html, /1,500,000|حتى 3 سنوات/);
  assert.match(html, /data-attribution-only/);
  assert.match(html, /data-campaign-slug="finance-750k-plus"/);
  assert.ok(html.indexOf('id="wizard"') < html.indexOf('id="faq"'));
});

test('750k application requires consent and the relevant branch only', () => {
  assert.equal(formSchema.fields.find(f => f.key === 'homeAddress').label, 'عنوان السكن (المحافظة والمنطقة فقط)');
  const data = { name: 'اختبار محلي', phone: '01000000000', homeAddress: 'القاهرة، مدينة نصر', consent: true, workType: 'صاحب عمل', workDetail: 'تجارة', jobTitle: 'مدير', loanHistory: 'لديّ قرض حاليًا', loanAbove500k: 'مش متأكد', creditHistory: 'ملتزم بالسداد' };
  const legacy = {...formSchema, fields:formSchema.fields.filter(f => f.key !== 'loanHistory')};
  for (const loanHistory of ['', undefined, 'invalid']) assert.ok(normalizeCampaignSubmission({...data, loanHistory}, legacy, campaign.slug).error);
  for (const loanHistory of formSchema.fields.find(f => f.key === 'loanHistory').options) {
    assert.equal(normalizeCampaignSubmission({...data, loanHistory}, legacy, campaign.slug).value.loanHistory, loanHistory);
  }
  assert.equal(normalizeCampaignSubmission(data, legacy, 'other').value.loanHistory, undefined);
  for (const creditHistory of ['', undefined, 'invalid']) assert.ok(normalize({...data, creditHistory}).error);
  const choices = formSchema.fields.find(f => f.key === 'creditHistory').options;
  assert.deepEqual(choices.map(creditHistory => repaymentMarker(normalize({...data, creditHistory}).value.creditHistory).key),
    ['regular', 'sometimes_late', 'currently_late', 'unknown']);
  assert.ok(normalize({...data, homeAddress: '   '}).error);
  assert.equal(normalize(data).value.homeAddress, data.homeAddress);
  assert.equal(normalize(data).value.jobTitle, undefined);
  assert.ok(normalize({...data, workDetail: ''}).error);
  assert.ok(normalize({...data, loanAbove500k: ''}).error);
  const never = {...data, loanHistory:'لم أحصل على قرض من قبل'};
  assert.equal(normalizeCampaignSubmission(never, legacy, campaign.slug).value.loanAbove500k, undefined);
  assert.ok(normalize({...never,loanAbove500k:''}).value);
  assert.ok(normalize({...data, consent: false}).error);
  const senior = {...data, workType: 'بشغل وظيفة عليا', loanAbove500k: '500 ألف جنيه أو أقل'};
  assert.equal(normalize(senior).value.workDetail, undefined);
  assert.equal(normalize(senior).value.loanAbove500k, senior.loanAbove500k);
  assert.ok(normalize({...senior, jobTitle: ''}).error);
});

test('finance-750k keeps the original work fields and validates only visible loan questions', async () => {
  const { ORIGINAL_FORM_FIELDS: fields } = await import('./lib/store.js');
  const { normalizeForCampaign } = await import('./lib/form-submission.js');
  const store = { getCampaignBySlug: async slug => ({id:'test',slug,status:'published'}), getFormSchema: async () => ({fields}) };
  const base = { campaignSlug:'finance-750k', name:'اختبار محلي',phone:'01000000000',workType:'shop',workDetail:'تجارة',workAddress:'القاهرة المعادي',creditHistory:'regular',consent:true };
  const submit = extra => normalizeForCampaign(store, {...base,...extra});
  const html = await renderCampaignPage({ campaign:{slug:base.campaignSlug}, page, formSchema:{fields} }, await loadTemplate());
  assert.match(html, /data-loan-fields=/);
  assert.match(html, /src="\/app.js"/);
  assert.ok((await submit({})).error);
  assert.ok((await submit({loanHistory:'invalid'})).error);
  for (const loanHistory of ['لديّ قرض حاليًا','سبق لي الحصول على قرض وسددته بالكامل']) {
    assert.ok((await submit({loanHistory})).error);
    assert.ok((await submit({loanHistory,loanAbove500k:'invalid'})).error);
    const {value} = await submit({loanHistory,loanAbove500k:'مش متأكد'});
    assert.equal(value.loanHistory,loanHistory);
    assert.equal(value.loanAbove500k,'مش متأكد');
    assert.equal(value.workAddress,base.workAddress);
  }
  const never = await submit({loanHistory:'لم أحصل على قرض من قبل',loanAbove500k:'مش متأكد'});
  assert.equal(never.value.loanAbove500k,undefined);
  assert.equal((await submit({campaignSlug:'other',loanHistory:'invalid'})).value.loanHistory,undefined);
});
