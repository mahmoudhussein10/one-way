import { decrypt } from './server-api.js';
import { applyLeadFilters, buildLeadsCsv, LEAD_CSV_COLUMNS, leadSummaryFields, listSafeLead, repaymentMarker } from './crm.js';

// Explicit owner/admin operations; no plaintext is persisted or returned by search.
export async function queryCustomers(store, filters, query, { includeAnswers = false, includeSummary = false } = {}) {
  const candidates = [];
  for (let page=1;;page++) {
    const result = await store.listLeads({filters,page,perPage:100});
    const batch = Array.isArray(result) ? applyLeadFilters(result, filters) : result.leads || [];
    candidates.push(...batch);
    if (candidates.length > 5000 || (!Array.isArray(result) && result.total > 5000)) throw Object.assign(new Error('حدد الحملة أو الفترة لتقليل البحث إلى ٥٠٠٠ طلب.'), {status:422});
    if (Array.isArray(result) || batch.length < 100 || (result.total != null && candidates.length >= result.total)) break;
  }
  const q=String(query.q || '').trim().toLocaleLowerCase();
  const answerKey=String(query.answer_key || '').trim();
  const answerValue=String(query.answer_value || '').trim().toLocaleLowerCase();
  if (answerKey && !/^[a-zA-Z][a-zA-Z0-9_]{0,49}$/.test(answerKey)) throw Object.assign(new Error('مفتاح الإجابة غير صحيح.'),{status:400});
  const matches=[];
  for (const candidate of candidates) {
    const record=candidate.encrypted ? candidate : await store.getLead(candidate.id);
    if(!record)continue;
    let answers;
    try { answers=record.encrypted ? decrypt(record.encrypted) : record.answers || {}; }
    catch { throw Object.assign(new Error('تعذر قراءة البيانات المشفرة. تحقق من مفتاح التشفير.'),{status:500}); }
    if(q && ![record.id,answers.name,answers.phone].some(v=>String(v || '').toLocaleLowerCase().includes(q)))continue;
    if(answerKey && !String(answers[answerKey] ?? '').toLocaleLowerCase().includes(answerValue))continue;
    if(query.credit) {
      const key=repaymentMarker(answers.creditHistory ?? answers.creditHistoryLabel).key;
      const wanted=query.credit==='late' ? ['sometimes_late','currently_late'] : [query.credit];
      if(!wanted.includes(key))continue;
    }
    matches.push({...listSafeLead(record),...(includeSummary?leadSummaryFields(answers):{}),...(includeAnswers?{answers}: {})});
  }
  return matches;
}

export function customersCsv(rows) {
  const keys=[...new Set(rows.flatMap(row=>Object.keys(row.answers || {})))].filter(k=>!['id','createdAt','screening'].includes(k));
  const columns=[...LEAD_CSV_COLUMNS,...keys.map(k=>[`answer:${k}`,k])];
  const flat=rows.map(row=>({...row,...Object.fromEntries(keys.map(k=>[`answer:${k}`, typeof row.answers?.[k]==='object'?JSON.stringify(row.answers[k]):row.answers?.[k]]))}));
  return '\uFEFF'+buildLeadsCsv(flat,columns);
}
