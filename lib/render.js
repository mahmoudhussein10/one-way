// lib/render.js — renders a campaign landing page as HTML by composing the
// original template (index.html, template `original-v1`) with campaign
// content substituted. Branding, logo, styles.css, and RTL layout are
// reused unchanged; only campaign content is swapped in. ALL campaign
// content is escaped — stored content is never injected as raw HTML.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ORIGINAL_PAGE_CONTENT } from './store.js';

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[char]));
}

function escapeAttr(value) {
  return escapeHtml(value).replace(/\n/g, '&#10;');
}

function isHexColor(value) {
  return typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value);
}

export async function loadTemplate() {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  return readFile(path.join(root, 'index.html'), 'utf8');
}

function benefitItem(benefit) {
  if (typeof benefit === 'string') return { title: benefit, text: '' };
  if (benefit && typeof benefit === 'object') return { title: String(benefit.title || ''), text: String(benefit.text || '') };
  return { title: '', text: '' };
}

export function renderCampaignPage({ campaign, page, formSchema }, templateHtml) {
  if (typeof templateHtml !== 'string' || !templateHtml) {
    throw new Error('renderCampaignPage requires the original template HTML.');
  }
  const stored = (page && page.content && typeof page.content === 'object') ? page.content : {};
  const content = {
    ...ORIGINAL_PAGE_CONTENT,
    ...stored,
    offer: { ...ORIGINAL_PAGE_CONTENT.offer, ...(stored.offer || {}) },
    colors: { ...(stored.colors || {}) },
    contact: { ...(stored.contact || {}) },
    benefits: Array.isArray(stored.benefits) ? stored.benefits : [],
    faq: Array.isArray(stored.faq) ? stored.faq : []
  };
  void formSchema; // The form itself is rendered client-side by app.js from the same fields.
  const slug = campaign?.slug || 'original';

  let html = templateHtml;

  // Campaign pages live under /c/<slug>, so relative asset paths would
  // resolve under /c/ — make them root-absolute. The original `/` page is
  // served from index.html itself and never goes through this substitution.
  html = html.replaceAll('href="styles.css"', 'href="/styles.css"');
  html = html.replaceAll('src="tracking.js"', 'src="/tracking.js"');
  html = html.replaceAll('src="app.js"', 'src="/app.js"');
  html = html.replaceAll('href="public-logo.png"', 'href="/public-logo.png"');
  html = html.replaceAll('src="public-logo.png"', 'src="/public-logo.png"');

  // Hero headline: multi-line headlines render with the last line emphasized,
  // mirroring the original <br><em>…</em> layout. Everything is escaped.
  const lines = String(content.headline || '').split('\n').map((line) => line.trim()).filter(Boolean);
  const headlineHtml = lines.length > 1
    ? `${lines.slice(0, -1).map(escapeHtml).join('<br>')}<br><em>${escapeHtml(lines.at(-1))}</em>`
    : escapeHtml(lines[0] || '');
  html = html.replace(/<h1>[\s\S]*?<\/h1>/, `<h1>${headlineHtml}</h1>`);
  html = html.replace(/<p class="hero-text">[\s\S]*?<\/p>/, `<p class="hero-text">${escapeHtml(content.subheadline)}</p>`);
  html = html.replace(
    /<meta name="description" content="[^"]*" \/>/,
    `<meta name="description" content="${escapeAttr(content.subheadline)}" />`
  );

  // Offer row.
  if (content.offer.amount) {
    html = html.replace(
      /<strong>حتى [^<]*<\/strong><span>جنيه تمويل<\/span>/,
      `<strong>حتى ${escapeHtml(content.offer.amount)}</strong><span>${escapeHtml(content.offer.amountLabel || 'جنيه تمويل')}</span>`
    );
  }
  if (content.offer.term) {
    html = html.replace(
      /<strong>حتى [^<]*<\/strong><span>فترات سداد<\/span>/,
      `<strong>حتى ${escapeHtml(content.offer.term)}</strong><span>${escapeHtml(content.offer.termLabel || 'فترات سداد')}</span>`
    );
  }

  // Optional benefits + FAQ sections, inserted before the form section using
  // the template's existing section/step classes (no redesign).
  const extraSections = [];
  if (content.benefits.length) {
    const items = content.benefits.map((benefit, index) => {
      const item = benefitItem(benefit);
      return `<article><span class="step-number">${String(index + 1).padStart(2, '0')}</span><h3>${escapeHtml(item.title)}</h3>${item.text ? `<p>${escapeHtml(item.text)}</p>` : ''}</article>`;
    }).join('');
    extraSections.push(`<section class="how" id="benefits"><div class="section-title"><p class="eyebrow">ليه تختار One Way؟</p><h2>${escapeHtml(content.benefitsTitle || 'مميزات تمويلك معانا.')}</h2></div><div class="steps">${items}</div></section>`);
  }
  if (content.faq.length) {
    const items = content.faq.map((entry) => {
      const question = typeof entry === 'string' ? entry : String(entry?.question || '');
      const answer = typeof entry === 'string' ? '' : String(entry?.answer || '');
      return `<article><span class="step-number">؟</span><h3>${escapeHtml(question)}</h3>${answer ? `<p>${escapeHtml(answer)}</p>` : ''}</article>`;
    }).join('');
    extraSections.push(`<section class="how" id="faq"><div class="section-title"><p class="eyebrow">أسئلة شائعة</p><h2>عندك سؤال؟</h2></div><div class="steps">${items}</div></section>`);
  }
  if (extraSections.length) {
    html = html.replace('<section class="form-section"', `${extraSections.join('\n    ')}\n    <section class="form-section"`);
  }

  // Optional campaign accent colors (validated hex only).
  if (isHexColor(content.colors.primary)) {
    const deep = isHexColor(content.colors.deep) ? content.colors.deep : content.colors.primary;
    html = html.replace('</head>', `<style>:root{--orange:${content.colors.primary};--orange-deep:${deep}}</style>\n</head>`);
  }

  // Optional contact line in the footer.
  if (content.contact.phone || content.contact.whatsapp || content.contact.email) {
    const parts = [];
    if (content.contact.phone) parts.push(`تليفون: <b dir="ltr">${escapeHtml(content.contact.phone)}</b>`);
    if (content.contact.whatsapp) parts.push(`واتساب: <b dir="ltr">${escapeHtml(content.contact.whatsapp)}</b>`);
    if (content.contact.email) parts.push(`إيميل: <b dir="ltr">${escapeHtml(content.contact.email)}</b>`);
    html = html.replace('</footer>', `<span>${parts.join(' · ')}</span></footer>`);
  }

  // Campaign identity for the form: app.js reads these and submits them
  // with the lead (campaignSlug + attribution). Thank-you message is shown
  // by app.js after a successful submission.
  const thankYouAttr = content.thankYou ? ` data-thank-you="${escapeAttr(content.thankYou)}"` : '';
  html = html.replace(
    '<form class="form-card" id="wizard" novalidate>',
    `<form class="form-card" id="wizard" novalidate data-campaign-slug="${escapeAttr(slug)}"${thankYouAttr}>`
  );

  return html;
}
