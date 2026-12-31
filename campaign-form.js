// Public campaign form. Schema is escaped into a data attribute by the server.
(() => {
  const wizard = document.querySelector('#wizard');
  const area = document.querySelector('#stepContent');
  const error = document.querySelector('#formError');
  const fields = JSON.parse(wizard.dataset.fields || '[]');
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const values = Object.create(null);
  const labels = { shop:'محل تجاري', kiosk:'كشك', company:'شركة', restaurant:'مطعم أو كافيه', trade:'تجارة', workshop:'ورشة', service:'عمل حر', employee:'موظف', other:'أخرى', government:'حكومي', private:'خاص', public:'قطاع عام', regular:'ملتزم بالسداد', sometimes_late:'تأخير أحيانًا', currently_late:'تأخير حالي', unknown:'غير معروف' };
  const options = f => (f.options || []).map(o => typeof o === 'object' ? o : {value:o,label:labels[o] || o});
  const visible = f => {
    const c = f.showIf;
    return !c || ((c.exists !== true || Boolean(values[c.field])) && (c.equals === undefined || values[c.field] === c.equals) && (c.notEquals === undefined || values[c.field] !== c.notEquals) && (!Array.isArray(c.in) || c.in.includes(values[c.field])));
  };
  if (document.body.dataset.primary) {
    document.documentElement.style.setProperty('--orange', document.body.dataset.primary);
    document.documentElement.style.setProperty('--orange-deep', document.body.dataset.deep);
  }
  area.innerHTML = '<div class="field-grid one-page-fields">' + fields.map((f,i) => {
    const id = `campaign-field-${i}`, name=esc(f.key), title=esc(f.label), req=f.required?' required':'';
    let input;
    if (f.type === 'checkbox') input=`<label class="consent full"><input id="${id}" name="${name}" type="checkbox"${req}><span>${title}${f.required?' (مطلوب)':''}</span></label>`;
    else {
      const label=`<label for="${id}">${title}${f.required?' <small class="required-tag">(مطلوب)</small>':''}</label>`;
      if (f.type === 'textarea') input=label+`<textarea id="${id}" name="${name}" maxlength="1000"${req}></textarea>`;
      else if (['select','radio'].includes(f.type) && options(f).length) input=label+`<select id="${id}" name="${name}"${req}><option value="">اختر…</option>${options(f).map(o=>`<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('')}</select>`;
      else input=label+`<input id="${id}" name="${name}" type="${({phone:'tel',number:'number',date:'date'})[f.type] || 'text'}" maxlength="1000"${f.type==='phone'?' inputmode="tel" autocomplete="tel"':''}${req}>`;
    }
    return `<div class="field full" data-field-index="${i}">${input}</div>`;
  }).join('') + '<label class="website-field" aria-hidden="true">Website<input name="website" tabindex="-1" autocomplete="off"></label><div class="form-actions full"><button class="button primary" id="submitBtn" type="submit">إرسال الطلب ←</button></div></div>';
  function update() {
    // A hidden answer cannot trigger a downstream conditional field.
    for (let pass=0;pass<fields.length;pass++) for (const f of fields) if (!visible(f)) delete values[f.key];
    for (const [i,f] of fields.entries()) {
      const wrapper=area.querySelector(`[data-field-index="${i}"]`), show=visible(f);
      wrapper.hidden=!show;
      for (const input of wrapper.querySelectorAll('input,select,textarea')) { input.disabled=!show; if(!show){if(input.type==='checkbox')input.checked=false;else input.value='';} }
    }
  }
  area.addEventListener('input', e => { const input=e.target;values[input.name]=input.type==='checkbox'?input.checked:input.value;error.textContent='';update(); });
  area.addEventListener('change', e => { if(e.target.name==='analyticsConsent')window.metaTracking?.setConsent(e.target.checked); });
  update();
  let busy=false;
  const storageKey=`owf-idempotency-${wizard.dataset.campaignSlug}`;
  let key;
  try { key=sessionStorage.getItem(storageKey); } catch {}
  key ||= crypto.randomUUID();
  try {sessionStorage.setItem(storageKey,key);} catch {}
  wizard.addEventListener('submit', async e => {
    e.preventDefault(); if(busy || !wizard.reportValidity())return;
    busy=true;const button=area.querySelector('#submitBtn');button.disabled=true;error.textContent='';
    try {
      const response=await fetch('/api/leads',{method:'POST',headers:{'content-type':'application/json','idempotency-key':key},body:JSON.stringify({...values,website:area.querySelector('[name="website"]').value,campaignSlug:wizard.dataset.campaignSlug,attribution:window.metaTracking?.getAttribution?.() || {}})});
      const result=await response.json();if(!response.ok || !result.id)throw Error(result.error || 'تعذر حفظ الطلب. حاول مرة أخرى.');
      try {sessionStorage.removeItem(storageKey);}catch{}
      try { if (!result.duplicate) window.metaTracking?.trackLead?.(); } catch { /* A saved request stays successful. */ }
      area.innerHTML=`<div class="confirmation-card" tabindex="-1"><h3>${esc(wizard.dataset.thankYou || 'تم تسجيل طلبك')}</h3><p>رقم الطلب: <strong dir="ltr">${esc(result.id)}</strong></p></div>`;
      area.querySelector('.confirmation-card').focus();
    } catch(e){error.textContent=e.message;busy=false;button.disabled=false;}
  });
  document.querySelectorAll('[data-start]').forEach(b=>b.addEventListener('click',()=>{wizard.scrollIntoView({behavior:'smooth'});area.querySelector('select:not([disabled]),input:not([disabled])')?.focus({preventScroll:true});}));
})();
