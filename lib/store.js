// lib/store.js — one store interface, two implementations (see docs/SCHEMA_CONTRACT.md).
//
// createLocalStore(rootDir, options) — JSON files under <rootDir>/data/:
//   leads.json    (existing encrypted blobs + metadata fields alongside `encrypted`)
//   platform.json ({ campaigns, landingPages, formSchemas, adSpend, auditLog,
//                    leadEvents, leadNotes, leadTags, leadTagLinks, settings })
// createSupabaseStore() — the same methods over PostgREST via lib/server-api.js.
//
// Both expose the identical method set: getCampaignBySlug, getCampaign,
// getCampaignById, listCampaigns, createCampaign, updateCampaign,
// deleteCampaign, getLandingPage, createLandingPage, saveLandingPageVersion,
// listLandingPageVersions, getFormSchema, createFormSchema,
// saveFormSchemaVersion, listFormSchemaVersions, saveLead, listLeads,
// getLead, updateLead, findLeadsByPhoneHash, addNote, listLeadNotes, addTag,
// listLeadTags, addEvent, listLeadEvents, listEvents, recordSpend, listSpend,
// getSetting, saveSetting, audit — plus a `sessionStore` property
// (local: options.sessionStore; Supabase: supabaseSessionStore()).
//
// Calling-convention note: the Phase 3/4 admin handlers and lib/crm.js
// createSupabaseStoreAdapter() call several methods positionally
// (addNote(leadId, author, body), addEvent(leadId, type, actor, payload),
// audit(actor, action, entity, entityId, details),
// saveLandingPageVersion(pageId, content, actor, note)), while the Phase 2
// public path and its tests call them with a single options object
// (addNote(leadId, { author, body }), audit({ actor, action, ... }),
// saveLandingPageVersion(campaignId, content, opts)). Both forms are
// accepted; the object form is the documented one, the positional form is
// the handler/adapter form. Patch objects accept both camelCase and
// snake_case keys (handlers pass snake_case: assigned_to, follow_up_at,
// published_at, campaign_id, spend_date). List filters accept either a
// `filters` object or flat keys, and `perPage` as an alias of `pageSize`.
//
// Spelling: the local store returns camelCase; the Supabase store returns
// the row spelling PostgREST returns (snake_case) for the list/read
// methods that mirror lib/crm.js's adapter, and the camelCase-mapped shape
// of the original 15 methods elsewhere. Handlers tolerate both spellings.
// List outputs (versions, notes, events) additionally carry snake_case
// aliases (created_at/created_by/lead_id) because dashboard.js reads those.
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { supabase, supabaseSessionStore } from './server-api.js';

// Form fields of the original landing-page form (see app.js / index.html).
export const ORIGINAL_FORM_FIELDS = [
  { name: 'name', type: 'text', label: 'الاسم بالكامل', required: true },
  { name: 'phone', type: 'tel', label: 'رقم الموبايل / واتساب', required: true },
  { name: 'workType', type: 'choice', label: 'بتشتغل إيه؟', required: true, options: ['shop', 'kiosk', 'company', 'restaurant', 'trade', 'workshop', 'service', 'employee', 'other'] },
  { name: 'employmentSector', type: 'choice', label: 'جهة عملك تبع أي قطاع؟', required: false, options: ['government', 'private', 'public'] },
  { name: 'workplaceType', type: 'choice', label: 'بتشتغل فين؟', required: false, options: [] },
  { name: 'workplaceTypeOther', type: 'text', label: 'اكتب نوع جهة العمل', required: false },
  { name: 'jobTitle', type: 'text', label: 'مسمّاك الوظيفي أو بتشتغل إيه بالتحديد؟', required: false },
  { name: 'workDetail', type: 'text', label: 'اشرح طبيعة شغلك', required: false },
  { name: 'workAddress', type: 'text', label: 'عنوان الشغل أو النشاط', required: true },
  { name: 'creditHistory', type: 'choice', label: 'سجل السداد (الآي سكور) حسب معرفتك', required: true, options: ['regular', 'sometimes_late', 'currently_late', 'unknown'] },
  { name: 'consent', type: 'checkbox', label: 'أوافق على استخدام بياناتي لمراجعة الطلب والتواصل معي بخصوصه.', required: true },
  // GAP-2 fix (2026-11-29): analyticsConsent was collected by the live
  // page and carried in seed.sql but missing here. Canonical list is now
  // the 12 fields the live page collects; jobTitleOther stays OUT — it
  // exists as dead state in app.js (never rendered as an input).
  { name: 'analyticsConsent', type: 'checkbox', label: 'اختياري: أوافق على استخدام Meta لقياس الزيارات والطلبات وتحسين الإعلانات.', required: false }
];

// Content of the original landing page (template `original-v1`, index.html).
export const ORIGINAL_PAGE_CONTENT = {
  headline: 'خلّي خطوتك الجاية أقرب.',
  subheadline: 'جاوب على شوية أسئلة بسيطة عشان نراجع مدى مناسبة طلبك لشروط التمويل.',
  offer: { amount: '1,500,000', amountLabel: 'جنيه تمويل', term: '3 سنوات', termLabel: 'فترات سداد' },
  benefits: [],
  faq: [],
  colors: {},
  contact: {},
  thankYou: 'طلبك وصلنا يا بطل'
};

function seedPlatform() {
  const now = new Date().toISOString();
  const campaignId = randomUUID();
  const pageId = randomUUID();
  const schemaId = randomUUID();
  const campaign = {
    id: campaignId, slug: 'original', name: 'One Way Finance — Original',
    objective: '', platform: 'meta', status: 'published',
    landingPageId: pageId, formSchemaId: schemaId,
    offer: { amount: '1,500,000', term: '3 سنوات' }, tracking: {},
    createdAt: now, updatedAt: now, publishedAt: now
  };
  const landingPage = {
    id: pageId, campaignId, template: 'original-v1',
    content: ORIGINAL_PAGE_CONTENT, status: 'published', version: 1,
    versions: [{ version: 1, content: ORIGINAL_PAGE_CONTENT, status: 'published', note: 'Original landing page', createdAt: now }]
  };
  const formSchema = {
    id: schemaId, campaignId, name: 'Original application form', version: 1,
    fields: ORIGINAL_FORM_FIELDS, steps: [],
    versions: [{ version: 1, fields: ORIGINAL_FORM_FIELDS, createdAt: now }]
  };
  return { campaigns: [campaign], landingPages: [landingPage], formSchemas: [formSchema], adSpend: [], auditLog: [], leadEvents: [], leadNotes: [], leadTags: [], leadTagLinks: [], settings: {} };
}

function emptyPlatform() {
  return { campaigns: [], landingPages: [], formSchemas: [], adSpend: [], auditLog: [], leadEvents: [], leadNotes: [], leadTags: [], leadTagLinks: [], settings: {} };
}

// ---- Shared normalizers (both implementations) ----

// A date-only value ('YYYY-MM-DD') as an inclusive day bound: from -> start
// of day, to -> end of day. Full ISO timestamps pass through unchanged.
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
function dayStart(value) {
  return DATE_ONLY.test(value) ? `${value}T00:00:00.000Z` : value;
}
function dayEnd(value) {
  return DATE_ONLY.test(value) ? `${value}T23:59:59.999Z` : value;
}

// Patch objects accept camelCase or snake_case keys; normalize to camelCase.
function normalizeLeadPatch(patch = {}) {
  const out = {};
  const map = {
    status: 'status', campaignId: 'campaignId', campaign_id: 'campaignId',
    phoneHash: 'phoneHash', phone_hash: 'phoneHash',
    assignedTo: 'assignedTo', assigned_to: 'assignedTo',
    followUpAt: 'followUpAt', follow_up_at: 'followUpAt',
    score: 'score', scoreReasons: 'scoreReasons', score_reasons: 'scoreReasons',
    attribution: 'attribution',
    formSchemaVersion: 'formSchemaVersion', form_schema_version: 'formSchemaVersion',
  };
  for (const [key, value] of Object.entries(patch)) {
    if (map[key] !== undefined) out[map[key]] = value;
  }
  return out;
}

function normalizeCampaignPatch(patch = {}) {
  const out = {};
  const map = {
    slug: 'slug', name: 'name', objective: 'objective', platform: 'platform',
    status: 'status', offer: 'offer', tracking: 'tracking',
    publishedAt: 'publishedAt', published_at: 'publishedAt',
    archivedAt: 'archivedAt', archived_at: 'archivedAt',
    landingPageId: 'landingPageId', landing_page_id: 'landingPageId',
    formSchemaId: 'formSchemaId', form_schema_id: 'formSchemaId',
    createdBy: 'createdBy', created_by: 'createdBy',
  };
  for (const [key, value] of Object.entries(patch)) {
    if (map[key] !== undefined) out[map[key]] = value;
  }
  return out;
}

// recordSpend accepts camelCase or snake_case keys; normalize to camelCase.
function normalizeSpendEntry(entry = {}) {
  return {
    campaignId: entry.campaignId ?? entry.campaign_id,
    spendDate: entry.spendDate ?? entry.spend_date,
    platform: entry.platform,
    spend: entry.spend ?? 0,
    impressions: entry.impressions ?? 0,
    clicks: entry.clicks ?? 0,
    source: entry.source || 'manual',
  };
}

// List filters accept a `filters` object, flat keys, or both (flat wins on
// conflict); `perPage` is an alias of `pageSize`.
function normalizeListArgs(args = {}) {
  const filters = { ...(args.filters || {}) };
  for (const key of ['campaignId', 'campaignIds', 'status', 'assignedTo', 'scoreMin', 'from', 'to', 'phoneHash']) {
    if (args[key] !== undefined) filters[key] = args[key];
  }
  return { filters, page: args.page ?? 1, pageSize: args.pageSize ?? args.perPage ?? 20 };
}

// addNote(leadId, { author, body }) or addNote(leadId, author, body).
function normalizeNoteArgs(second, third) {
  if (second && typeof second === 'object') return { author: second.author ?? null, body: second.body };
  return { author: second ?? null, body: third };
}

// addEvent(leadId, { type, actor, payload }) or addEvent(leadId, type, actor, payload).
function normalizeEventArgs(second, third, fourth) {
  if (second && typeof second === 'object') {
    return { type: second.type, actor: second.actor ?? null, payload: second.payload ?? {} };
  }
  return { type: second, actor: third ?? null, payload: fourth ?? {} };
}

// audit({ actor, action, entity, entityId, details }) or
// audit(actor, action, entity, entityId, details). The spend handler passes
// snake_case keys (entity_id) and no actor.
function normalizeAuditArgs(first, second, third, fourth, fifth) {
  if (first && typeof first === 'object') {
    return {
      actor: first.actor ?? null, action: first.action, entity: first.entity,
      entityId: first.entityId ?? first.entity_id ?? null, details: first.details ?? {},
    };
  }
  return { actor: first ?? null, action: second, entity: third, entityId: fourth ?? null, details: fifth ?? {} };
}

// saveLandingPageVersion(campaignId, content, opts) or
// saveLandingPageVersion(pageId, content, actor, note). Returns
// { actor, note, opts } with opts normalized to an object.
function normalizePageVersionArgs(third, fourth) {
  if (third && typeof third === 'object') return { actor: third.actor ?? null, note: third.note ?? null, opts: third };
  return { actor: third ?? null, note: fourth ?? null, opts: {} };
}

// List-safe lead metadata: never includes the encrypted applicant blob.
function listSafeLeadRow(lead) {
  return {
    id: lead.id, createdAt: lead.createdAt ?? lead.created_at ?? null,
    campaignId: lead.campaignId ?? lead.campaign_id ?? null,
    status: lead.status || 'new', phoneHash: lead.phoneHash ?? lead.phone_hash ?? null,
    assignedTo: lead.assignedTo ?? lead.assigned_to ?? null,
    followUpAt: lead.followUpAt ?? lead.follow_up_at ?? null,
    score: lead.score ?? 0,
    formSchemaVersion: lead.formSchemaVersion ?? lead.form_schema_version ?? null,
    // Permitted advertising attribution (UTM/fbclid/referrer) is metadata,
    // not applicant answers — staff need it to see where a lead came from.
    attribution: lead.attribution || {},
  };
}

export function createLocalStore(rootDir, options = {}) {
  const leadsPath = options.leadsPath || path.join(rootDir, 'data', 'leads.json');
  const platformPath = options.platformPath || path.join(rootDir, 'data', 'platform.json');
  let queue = Promise.resolve();
  const withLock = (fn) => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  };

  async function readJsonFile(file, fallback) {
    try {
      const data = JSON.parse(await readFile(file, 'utf8'));
      return data ?? fallback;
    } catch (error) {
      if (error.code === 'ENOENT') return fallback;
      throw error;
    }
  }
  async function writeJsonFile(file, value) {
    await mkdir(path.dirname(file), { recursive: true });
    const tempPath = `${file}.${process.pid}.tmp`;
    await writeFile(tempPath, JSON.stringify(value), 'utf8');
    await rename(tempPath, file);
  }
  async function readPlatform() {
    const platform = await readJsonFile(platformPath, null);
    if (!platform || !Array.isArray(platform.campaigns) || platform.campaigns.length === 0) {
      const seeded = (!platform || !Array.isArray(platform.campaigns)) ? seedPlatform() : platform;
      if (!platform || !Array.isArray(platform.campaigns)) {
        await writeJsonFile(platformPath, seeded);
        return seeded;
      }
      // Platform file exists but has no campaigns (should not happen after
      // seeding); do not invent data over an explicit empty state.
      return { ...emptyPlatform(), ...platform };
    }
    return { ...emptyPlatform(), ...platform };
  }
  async function readLeads() {
    const leads = await readJsonFile(leadsPath, []);
    return Array.isArray(leads) ? leads : [];
  }

  function publicPage(page, versionEntry) {
    return {
      id: page.id, campaignId: page.campaignId, template: page.template,
      content: versionEntry.content, status: versionEntry.status, version: versionEntry.version
    };
  }
  function publicSchema(schema, versionEntry) {
    return {
      id: schema.id, campaignId: schema.campaignId, name: schema.name,
      version: versionEntry.version, fields: versionEntry.fields, steps: schema.steps || []
    };
  }

  return {
    // Session store for lib/crm.js resolveCaller: the server passes its
    // memory session store instance via options.sessionStore. It is NOT
    // defaulted to a fresh in-memory store — a store nobody else shares
    // could never validate a session the server created.
    sessionStore: options.sessionStore || null,

    async getCampaignBySlug(slug) {
      return withLock(async () => {
        const platform = await readPlatform();
        return platform.campaigns.find((c) => c.slug === slug) || null;
      });
    },

    async getCampaign(id) {
      return withLock(async () => {
        const platform = await readPlatform();
        return platform.campaigns.find((c) => c.id === id) || null;
      });
    },

    async getCampaignById(id) {
      return withLock(async () => {
        const platform = await readPlatform();
        return platform.campaigns.find((c) => c.id === id) || null;
      });
    },

    async listCampaigns() {
      return withLock(async () => {
        const platform = await readPlatform();
        return [...platform.campaigns].sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      });
    },

    async createCampaign(data) {
      return withLock(async () => {
        if (!data || typeof data.slug !== 'string' || !data.slug.trim()) throw new Error('Campaign slug is required.');
        if (typeof data.name !== 'string' || !data.name.trim()) throw new Error('Campaign name is required.');
        const platform = await readPlatform();
        if (platform.campaigns.some((c) => c.slug === data.slug)) throw new Error('Campaign slug already exists.');
        const now = new Date().toISOString();
        const campaign = {
          id: randomUUID(), slug: data.slug.trim(), name: data.name.trim(),
          objective: data.objective || '', platform: data.platform || 'meta',
          status: data.status || 'draft',
          landingPageId: null, formSchemaId: null,
          offer: data.offer || {}, tracking: data.tracking || {},
          createdBy: data.createdBy || data.created_by || null,
          createdAt: now, updatedAt: now,
          publishedAt: data.status === 'published' ? now : null, archivedAt: null
        };
        // createCampaign accepts either flat fields (data.content /
        // data.fields, Phase 2) or the nested objects the admin handlers
        // pass (data.landingPage { content, template }, data.formSchema
        // { name, fields, steps }); nested wins when present.
        const pageContent = data.landingPage?.content ?? data.content ?? {};
        const page = {
          id: randomUUID(), campaignId: campaign.id, template: data.landingPage?.template || data.template || 'original-v1',
          content: pageContent, status: 'draft', version: 1,
          versions: [{ version: 1, content: pageContent, status: 'draft', note: 'Initial version', createdAt: now }]
        };
        const schemaFields = data.formSchema?.fields ?? data.fields ?? ORIGINAL_FORM_FIELDS;
        const schema = {
          id: randomUUID(), campaignId: campaign.id, name: data.formSchema?.name || data.formName || 'Application form', version: 1,
          fields: schemaFields, steps: data.formSchema?.steps ?? data.steps ?? [],
          versions: [{ version: 1, fields: schemaFields, createdAt: now }]
        };
        campaign.landingPageId = page.id;
        campaign.formSchemaId = schema.id;
        platform.campaigns.unshift(campaign);
        platform.landingPages.push(page);
        platform.formSchemas.push(schema);
        await writeJsonFile(platformPath, platform);
        return campaign;
      });
    },

    async updateCampaign(id, patch = {}) {
      return withLock(async () => {
        const platform = await readPlatform();
        const campaign = platform.campaigns.find((c) => c.id === id);
        if (!campaign) return null;
        const normalized = normalizeCampaignPatch(patch);
        if (typeof normalized.slug === 'string' && normalized.slug !== campaign.slug) {
          if (platform.campaigns.some((c) => c.slug === normalized.slug)) throw new Error('Campaign slug already exists.');
          campaign.slug = normalized.slug;
        }
        for (const field of ['name', 'objective', 'platform', 'offer', 'tracking', 'landingPageId', 'formSchemaId', 'createdBy']) {
          if (normalized[field] !== undefined) campaign[field] = normalized[field];
        }
        if (typeof normalized.status === 'string') {
          campaign.status = normalized.status;
          const now = new Date().toISOString();
          if (normalized.status === 'published' && !campaign.publishedAt) campaign.publishedAt = now;
          if (normalized.status === 'archived') campaign.archivedAt = now;
        }
        // Handlers pass published_at / archived_at explicitly (lifecycle
        // transitions); honour them over the status-derived values above.
        if (normalized.publishedAt !== undefined) campaign.publishedAt = normalized.publishedAt;
        if (normalized.archivedAt !== undefined) campaign.archivedAt = normalized.archivedAt;
        campaign.updatedAt = new Date().toISOString();
        await writeJsonFile(platformPath, platform);
        return campaign;
      });
    },

    async deleteCampaign(id) {
      return withLock(async () => {
        const platform = await readPlatform();
        const index = platform.campaigns.findIndex((c) => c.id === id);
        if (index === -1) return false;
        platform.campaigns.splice(index, 1);
        platform.landingPages = platform.landingPages.filter((p) => p.campaignId !== id);
        platform.formSchemas = platform.formSchemas.filter((s) => s.campaignId !== id);
        await writeJsonFile(platformPath, platform);
        return true;
      });
    },

    async getLandingPage(campaignId, opts = {}) {
      return withLock(async () => {
        const platform = await readPlatform();
        const page = platform.landingPages.find((p) => p.campaignId === campaignId);
        if (!page) return null;
        const versions = [...(page.versions || [])].sort((a, b) => b.version - a.version);
        if (opts.version) {
          const entry = versions.find((v) => v.version === opts.version);
          return entry ? publicPage(page, entry) : null;
        }
        if (opts.latest) return versions.length ? publicPage(page, versions[0]) : null;
        const published = versions.find((v) => v.status === 'published');
        return published ? publicPage(page, published) : null;
      });
    },

    async createLandingPage(campaignId, content, actorId) {
      return withLock(async () => {
        const platform = await readPlatform();
        const now = new Date().toISOString();
        let page = platform.landingPages.find((p) => p.campaignId === campaignId);
        if (page) {
          // getLandingPage() only surfaces published content, so the admin
          // PATCH flow calls createLandingPage for a campaign whose page
          // exists but is still a draft. Saving the merged content as a
          // new version on the existing page (instead of a second,
          // unreachable page row) is what the handler intends.
          const nextVersion = (page.versions || []).reduce((max, v) => Math.max(max, v.version), 0) + 1;
          const entry = { version: nextVersion, content: content || {}, status: page.status || 'draft', note: 'Updated via createLandingPage', createdBy: actorId || null, createdAt: now };
          page.versions.push(entry);
          page.content = entry.content;
          page.version = nextVersion;
          await writeJsonFile(platformPath, platform);
          return publicPage(page, entry);
        }
        page = {
          id: randomUUID(), campaignId, template: 'original-v1',
          content: content || {}, status: 'draft', version: 1, createdBy: actorId || null,
          versions: [{ version: 1, content: content || {}, status: 'draft', note: 'initial version', createdBy: actorId || null, createdAt: now }]
        };
        platform.landingPages.push(page);
        await writeJsonFile(platformPath, platform);
        return publicPage(page, page.versions[0]);
      });
    },

    async listLandingPageVersions(pageId) {
      return withLock(async () => {
        const platform = await readPlatform();
        const page = platform.landingPages.find((p) => p.id === pageId);
        if (!page) return [];
        return [...(page.versions || [])]
          .sort((a, b) => b.version - a.version)
          .map((v) => ({
            version: v.version, content: v.content, status: v.status,
            note: v.note ?? null, createdBy: v.createdBy ?? null, createdAt: v.createdAt ?? null,
            // snake_case aliases for dashboard.js (reads v.created_at).
            created_by: v.createdBy ?? null, created_at: v.createdAt ?? null,
          }));
      });
    },

    async saveLandingPageVersion(targetId, content, third, fourth) {
      return withLock(async () => {
        const { actor, note, opts } = normalizePageVersionArgs(third, fourth);
        const platform = await readPlatform();
        // Handler form: saveLandingPageVersion(pageId, content, actor, note).
        // Phase 2 form: saveLandingPageVersion(campaignId, content, opts).
        // A page id resolves to the page directly; otherwise the id is a
        // campaign id (existing behaviour, incl. creating the page).
        let page = platform.landingPages.find((p) => p.id === targetId);
        const now = new Date().toISOString();
        if (page) {
          const nextVersion = (page.versions || []).reduce((max, v) => Math.max(max, v.version), 0) + 1;
          // New versions are always drafts unless the caller explicitly
          // publishes (opts.status === 'published'). Previously the entry
          // inherited page.status, so editing a published page pushed the
          // edit live immediately — the draft never existed.
          const status = opts.status || 'draft';
          const entry = { version: nextVersion, content: content || {}, status, note: note || opts.note || '', createdBy: actor || null, createdAt: now };
          page.versions.push(entry);
          if (status === 'published') {
            page.content = entry.content;
            page.version = nextVersion;
            page.status = 'published';
          }
          page.updatedAt = now;
          await writeJsonFile(platformPath, platform);
          return publicPage(page, entry);
        }
        page = platform.landingPages.find((p) => p.campaignId === targetId);
        if (!page) {
          page = {
            id: randomUUID(), campaignId: targetId, template: opts.template || 'original-v1',
            content: content || {}, status: 'draft', version: 0, versions: []
          };
          platform.landingPages.push(page);
        }
        const nextVersion = (page.versions || []).reduce((max, v) => Math.max(max, v.version), 0) + 1;
        const status = opts.status || 'draft';
        const entry = { version: nextVersion, content: content || {}, status, note: note || opts.note || '', createdBy: actor || null, createdAt: now };
        page.versions.push(entry);
        if (status === 'published') {
          page.content = entry.content;
          page.version = nextVersion;
          page.status = 'published';
        }
        if (opts.template) page.template = opts.template;
        await writeJsonFile(platformPath, platform);
        return publicPage(page, entry);
      });
    },

    // Publish the LATEST version of a campaign's landing page: the latest
    // version entry becomes 'published' and the page row points at it.
    // Every save (PATCH or rollback) creates a draft; only this method
    // makes a version public. Returns null when the campaign has no page.
    async publishLandingPage(campaignId) {
      return withLock(async () => {
        const platform = await readPlatform();
        const page = platform.landingPages.find((p) => p.campaignId === campaignId);
        if (!page) return null;
        const versions = [...(page.versions || [])].sort((a, b) => b.version - a.version);
        const latest = versions[0];
        if (!latest) return null;
        latest.status = 'published';
        page.status = 'published';
        page.content = latest.content;
        page.version = latest.version;
        page.updatedAt = new Date().toISOString();
        await writeJsonFile(platformPath, platform);
        return publicPage(page, latest);
      });
    },

    async getFormSchema(campaignId, opts = {}) {
      return withLock(async () => {
        const platform = await readPlatform();
        const schema = platform.formSchemas.find((s) => s.campaignId === campaignId);
        if (!schema) return null;
        const versions = [...(schema.versions || [])].sort((a, b) => b.version - a.version);
        if (opts.version) {
          const entry = versions.find((v) => v.version === opts.version);
          return entry ? publicSchema(schema, entry) : null;
        }
        return versions.length ? publicSchema(schema, versions[0]) : null;
      });
    },

    async createFormSchema(campaignId, name, fields, steps, actorId) {
      return withLock(async () => {
        const platform = await readPlatform();
        const existing = platform.formSchemas.find((s) => s.campaignId === campaignId);
        if (existing) return publicSchema(existing, [...(existing.versions || [])].sort((a, b) => b.version - a.version)[0] || { version: existing.version, fields: existing.fields });
        const now = new Date().toISOString();
        const schema = {
          id: randomUUID(), campaignId, name: name || 'form', version: 1,
          fields: fields || [], steps: steps || [], createdBy: actorId || null,
          versions: [{ version: 1, fields: fields || [], steps: steps || [], createdBy: actorId || null, createdAt: now }]
        };
        platform.formSchemas.push(schema);
        await writeJsonFile(platformPath, platform);
        return publicSchema(schema, schema.versions[0]);
      });
    },

    async saveFormSchemaVersion(formSchemaId, fields, steps, actorId) {
      return withLock(async () => {
        const platform = await readPlatform();
        const schema = platform.formSchemas.find((s) => s.id === formSchemaId);
        if (!schema) throw new Error('Form schema not found.');
        const nextVersion = (schema.versions || []).reduce((max, v) => Math.max(max, v.version), 0) + 1;
        const entry = { version: nextVersion, fields: fields || [], steps: steps ?? schema.steps ?? [], createdBy: actorId || null, createdAt: new Date().toISOString() };
        schema.versions.push(entry);
        schema.fields = entry.fields;
        if (steps !== undefined) schema.steps = steps;
        schema.version = nextVersion;
        schema.updatedAt = new Date().toISOString();
        await writeJsonFile(platformPath, platform);
        return publicSchema(schema, entry);
      });
    },

    async listFormSchemaVersions(formSchemaId) {
      return withLock(async () => {
        const platform = await readPlatform();
        const schema = platform.formSchemas.find((s) => s.id === formSchemaId);
        if (!schema) return [];
        return [...(schema.versions || [])]
          .sort((a, b) => b.version - a.version)
          .map((v) => ({
            version: v.version, fields: v.fields, steps: v.steps ?? schema.steps ?? [],
            createdBy: v.createdBy ?? null, createdAt: v.createdAt ?? null,
            // snake_case aliases for dashboard.js (reads v.created_at).
            created_by: v.createdBy ?? null, created_at: v.createdAt ?? null,
          }));
      });
    },

    async saveLead(lead) {
      return withLock(async () => {
        const leads = await readLeads();
        const existing = leads.find((item) => item.idempotencyHash && item.idempotencyHash === lead.idempotencyHash);
        if (existing) return { record: existing, duplicate: true };
        const record = {
          ...lead,
          status: lead.status || 'new',
          score: lead.score ?? 0,
          scoreReasons: lead.scoreReasons || []
        };
        leads.unshift(record);
        await writeJsonFile(leadsPath, leads);
        return { record, duplicate: false };
      });
    },

    async listLeads(args = {}) {
      return withLock(async () => {
        const { filters, page, pageSize } = normalizeListArgs(args);
        let leads = await readLeads();
        if (filters.campaignId) leads = leads.filter((l) => l.campaignId === filters.campaignId);
        if (filters.campaignIds) leads = leads.filter((l) => filters.campaignIds.includes(l.campaignId));
        if (filters.status) leads = leads.filter((l) => (l.status || 'new') === filters.status);
        if (filters.assignedTo) leads = leads.filter((l) => l.assignedTo === filters.assignedTo);
        if (filters.scoreMin !== undefined && filters.scoreMin !== null) leads = leads.filter((l) => (l.score ?? 0) >= filters.scoreMin);
        if (filters.phoneHash) leads = leads.filter((l) => l.phoneHash === filters.phoneHash);
        if (filters.from) leads = leads.filter((l) => l.createdAt >= dayStart(filters.from));
        // A date-only `to` is inclusive of the whole day (analytics passes
        // YYYY-MM-DD ranges); a full timestamp compares exactly.
        if (filters.to) leads = leads.filter((l) => l.createdAt <= dayEnd(filters.to));
        leads = [...leads].sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
        const total = leads.length;
        const start = (Math.max(1, page) - 1) * pageSize;
        return { leads: leads.slice(start, start + pageSize), total, page: Math.max(1, page), pageSize };
      });
    },

    async getLead(id) {
      return withLock(async () => {
        const leads = await readLeads();
        return leads.find((l) => l.id === id) || null;
      });
    },

    async updateLead(id, patch = {}) {
      return withLock(async () => {
        const leads = await readLeads();
        const lead = leads.find((l) => l.id === id);
        if (!lead) return null;
        const normalized = normalizeLeadPatch(patch);
        for (const field of ['status', 'campaignId', 'phoneHash', 'assignedTo', 'followUpAt', 'score', 'scoreReasons', 'attribution', 'formSchemaVersion']) {
          if (normalized[field] !== undefined) lead[field] = normalized[field];
        }
        lead.updatedAt = new Date().toISOString();
        await writeJsonFile(leadsPath, leads);
        return lead;
      });
    },

    async findLeadsByPhoneHash(phoneHash, { excludeLeadId, campaignId } = {}) {
      return withLock(async () => {
        const leads = await readLeads();
        return leads
          .filter((l) => l.phoneHash && l.phoneHash === phoneHash)
          .filter((l) => (excludeLeadId === undefined || l.id !== excludeLeadId))
          .filter((l) => (campaignId === undefined || l.campaignId === campaignId))
          .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
          .map(listSafeLeadRow);
      });
    },

    async addNote(leadId, second, third) {
      return withLock(async () => {
        const { author, body } = normalizeNoteArgs(second, third);
        if (typeof body !== 'string' || !body.trim()) throw new Error('Note body is required.');
        const platform = await readPlatform();
        const note = { id: randomUUID(), leadId, author, body: body.trim(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
        platform.leadNotes.push(note);
        await writeJsonFile(platformPath, platform);
        return note;
      });
    },

    async listLeadNotes(leadId) {
      return withLock(async () => {
        const platform = await readPlatform();
        return (platform.leadNotes || [])
          .filter((n) => n.leadId === leadId)
          // Newest first; same-millisecond timestamps break ties by
          // insertion order (later insert = newer).
          .map((n, i) => ({ n, i }))
          .sort((a, b) => String(b.n.createdAt || '').localeCompare(String(a.n.createdAt || '')) || (b.i - a.i))
          .map(({ n }) => ({
            ...n,
            // snake_case aliases for dashboard.js (reads n.created_at).
            lead_id: n.leadId, created_at: n.createdAt, updated_at: n.updatedAt,
          }));
      });
    },

    async addTag(leadId, tagName) {
      return withLock(async () => {
        const name = typeof tagName === 'string' ? tagName.trim() : '';
        if (!name) throw new Error('Tag name is required.');
        const platform = await readPlatform();
        platform.leadTags = platform.leadTags || [];
        platform.leadTagLinks = platform.leadTagLinks || [];
        let tag = platform.leadTags.find((t) => t.name === name);
        if (!tag) {
          tag = { id: randomUUID(), name, createdAt: new Date().toISOString() };
          platform.leadTags.push(tag);
        }
        if (!platform.leadTagLinks.some((l) => l.leadId === leadId && l.tagId === tag.id)) {
          platform.leadTagLinks.push({ leadId, tagId: tag.id });
        }
        await writeJsonFile(platformPath, platform);
        return { id: tag.id, name: tag.name };
      });
    },

    async listLeadTags(leadId) {
      return withLock(async () => {
        const platform = await readPlatform();
        const links = (platform.leadTagLinks || []).filter((l) => l.leadId === leadId);
        const byId = new Map((platform.leadTags || []).map((t) => [t.id, t.name]));
        // Tag names (strings), matching lib/crm.js's adapter, the admin-hub
        // fake store, and dashboard.js (which renders each entry as text).
        return links.map((l) => byId.get(l.tagId)).filter(Boolean);
      });
    },

    async addEvent(leadId, second, third, fourth) {
      return withLock(async () => {
        const { type, actor, payload } = normalizeEventArgs(second, third, fourth);
        if (typeof type !== 'string' || !type) throw new Error('Event type is required.');
        const platform = await readPlatform();
        const event = { id: randomUUID(), leadId, type, actor, payload, createdAt: new Date().toISOString() };
        platform.leadEvents.push(event);
        await writeJsonFile(platformPath, platform);
        return event;
      });
    },

    async listLeadEvents(leadId) {
      return withLock(async () => {
        const platform = await readPlatform();
        return (platform.leadEvents || [])
          .filter((e) => e.leadId === leadId)
          // Newest first; same-millisecond timestamps break ties by
          // insertion order (later insert = newer).
          .map((e, i) => ({ e, i }))
          .sort((a, b) => String(b.e.createdAt || '').localeCompare(String(a.e.createdAt || '')) || (b.i - a.i))
          .map(({ e }) => ({
            ...e,
            // snake_case aliases for dashboard.js (reads e.created_at).
            lead_id: e.leadId, created_at: e.createdAt,
          }));
      });
    },

    async listEvents({ from, to, leadIds } = {}) {
      return withLock(async () => {
        const platform = await readPlatform();
        let events = [...(platform.leadEvents || [])];
        if (from) events = events.filter((e) => e.createdAt >= dayStart(from));
        if (to) events = events.filter((e) => e.createdAt <= dayEnd(to));
        if (Array.isArray(leadIds)) events = events.filter((e) => leadIds.includes(e.leadId));
        return events
          // Oldest first (analytics order); same-millisecond timestamps
          // keep insertion order.
          .map((e, i) => ({ e, i }))
          .sort((a, b) => String(a.e.createdAt || '').localeCompare(String(b.e.createdAt || '')) || (a.i - b.i))
          .map(({ e }) => ({ ...e, lead_id: e.leadId, created_at: e.createdAt }));
      });
    },

    async getSetting(key) {
      return withLock(async () => {
        const platform = await readPlatform();
        const settings = platform.settings || {};
        return Object.hasOwn(settings, key) ? settings[key] : null;
      });
    },

    async saveSetting(key, value) {
      return withLock(async () => {
        if (typeof key !== 'string' || !key) throw new Error('Setting key is required.');
        const platform = await readPlatform();
        platform.settings = platform.settings || {};
        platform.settings[key] = value;
        await writeJsonFile(platformPath, platform);
        return value;
      });
    },

    async recordSpend(entry = {}) {
      return withLock(async () => {
        const { campaignId, spendDate, platform: spendPlatform, spend, impressions, clicks, source } = normalizeSpendEntry(entry);
        if (!campaignId || !spendDate || !spendPlatform) throw new Error('campaignId, spendDate and platform are required.');
        const platformData = await readPlatform();
        const existing = platformData.adSpend.find((s) => s.campaignId === campaignId && s.spendDate === spendDate && s.platform === spendPlatform && s.source === source);
        const now = new Date().toISOString();
        if (existing) {
          existing.spend = spend; existing.impressions = impressions; existing.clicks = clicks;
          await writeJsonFile(platformPath, platformData);
          return existing;
        }
        const row = { id: randomUUID(), campaignId, spendDate, platform: spendPlatform, spend, impressions, clicks, source, createdAt: now };
        platformData.adSpend.push(row);
        await writeJsonFile(platformPath, platformData);
        return row;
      });
    },

    async listSpend({ campaignId, from, to } = {}) {
      return withLock(async () => {
        const platformData = await readPlatform();
        let rows = [...platformData.adSpend];
        if (campaignId) rows = rows.filter((s) => s.campaignId === campaignId);
        if (from) rows = rows.filter((s) => s.spendDate >= from);
        if (to) rows = rows.filter((s) => s.spendDate <= to);
        return rows.sort((a, b) => String(b.spendDate).localeCompare(String(a.spendDate)));
      });
    },

    async audit(first, second, third, fourth, fifth) {
      return withLock(async () => {
        const { actor, action, entity, entityId, details } = normalizeAuditArgs(first, second, third, fourth, fifth);
        if (!action || !entity) throw new Error('Audit action and entity are required.');
        const platformData = await readPlatform();
        const entry = { id: randomUUID(), actor, action, entity, entityId, details, createdAt: new Date().toISOString() };
        platformData.auditLog.push(entry);
        await writeJsonFile(platformPath, platformData);
        return entry;
      });
    }
  };
}

// ---- Supabase implementation (same method set, snake_case columns) ----

const mapCampaign = (r) => r && {
  id: r.id, slug: r.slug, name: r.name, objective: r.objective, platform: r.platform,
  status: r.status, landingPageId: r.landing_page_id, formSchemaId: r.form_schema_id,
  offer: r.offer || {}, tracking: r.tracking || {}, createdAt: r.created_at,
  updatedAt: r.updated_at, publishedAt: r.published_at, archivedAt: r.archived_at
};
const mapLandingPage = (r, contentOverride, versionOverride) => r && {
  id: r.id, campaignId: r.campaign_id, template: r.template,
  content: contentOverride !== undefined ? contentOverride : (r.content || {}),
  status: r.status, version: versionOverride !== undefined ? versionOverride : r.version
};
const mapFormSchema = (r, fieldsOverride, versionOverride) => r && {
  id: r.id, campaignId: r.campaign_id, name: r.name,
  version: versionOverride !== undefined ? versionOverride : r.version,
  fields: fieldsOverride !== undefined ? fieldsOverride : (r.fields || []), steps: r.steps || []
};
const mapLead = (r) => r && {
  id: r.id, createdAt: r.created_at, idempotencyHash: r.idempotency_hash, encrypted: r.encrypted,
  campaignId: r.campaign_id, status: r.status, phoneHash: r.phone_hash,
  assignedTo: r.assigned_to, followUpAt: r.follow_up_at, score: r.score,
  scoreReasons: r.score_reasons || [], attribution: r.attribution || {},
  formSchemaVersion: r.form_schema_version
};
const mapSpend = (r) => r && {
  id: r.id, campaignId: r.campaign_id, spendDate: r.spend_date, platform: r.platform,
  spend: Number(r.spend), impressions: r.impressions, clicks: r.clicks,
  source: r.source, createdAt: r.created_at
};
// Paged fetch for list endpoints PostgREST caps per request (mirrors
// lib/analytics-store.js fetchAll).
async function fetchAll(path) {
  const rows = [];
  let offset = 0;
  for (;;) {
    const sep = path.includes('?') ? '&' : '?';
    const page = await supabase(`${path}${sep}limit=1000&offset=${offset}`, { method: 'GET' });
    if (!Array.isArray(page) || page.length === 0) break;
    rows.push(...page);
    if (page.length < 1000) break;
    offset += 1000;
  }
  return rows;
}

export function createSupabaseStore() {
  const q = (value) => encodeURIComponent(String(value));
  return {
    // Session store for lib/crm.js resolveCaller (session-cookie auth).
    sessionStore: supabaseSessionStore(),

    async getCampaignBySlug(slug) {
      const rows = await supabase(`campaigns?select=*&slug=eq.${q(slug)}`, { method: 'GET' });
      return rows?.length ? mapCampaign(rows[0]) : null;
    },

    async getCampaign(id) {
      const rows = await supabase(`campaigns?select=*&id=eq.${q(id)}`, { method: 'GET' });
      return rows?.length ? mapCampaign(rows[0]) : null;
    },

    async getCampaignById(id) {
      const rows = await supabase(`campaigns?select=*&id=eq.${q(id)}`, { method: 'GET' });
      return rows?.length ? mapCampaign(rows[0]) : null;
    },

    async listCampaigns() {
      const rows = await supabase('campaigns?select=*&order=created_at.desc', { method: 'GET' });
      return (rows || []).map(mapCampaign);
    },

    async createCampaign(data) {
      if (!data?.slug || !data?.name) throw new Error('Campaign slug and name are required.');
      const rows = await supabase('campaigns', {
        method: 'POST',
        body: JSON.stringify({
          slug: data.slug, name: data.name, objective: data.objective || null,
          platform: data.platform || 'meta', status: data.status || 'draft',
          offer: data.offer || {}, tracking: data.tracking || {},
          created_by: data.createdBy || data.created_by || null
        })
      });
      const campaign = mapCampaign(Array.isArray(rows) ? rows[0] : rows);
      const now = new Date().toISOString();
      const pageContent = data.landingPage?.content ?? data.content ?? {};
      const pageRows = await supabase('landing_pages', {
        method: 'POST',
        body: JSON.stringify({ campaign_id: campaign.id, template: data.landingPage?.template || data.template || 'original-v1', content: pageContent, status: 'draft', version: 1 })
      });
      const page = Array.isArray(pageRows) ? pageRows[0] : pageRows;
      await supabase('landing_page_versions', {
        method: 'POST', headers: { prefer: 'return=minimal' },
        body: JSON.stringify({ landing_page_id: page.id, version: 1, content: pageContent, note: 'Initial version' })
      });
      const schemaFields = data.formSchema?.fields ?? data.fields ?? ORIGINAL_FORM_FIELDS;
      const schemaRows = await supabase('form_schemas', {
        method: 'POST',
        body: JSON.stringify({ campaign_id: campaign.id, name: data.formSchema?.name || data.formName || 'Application form', version: 1, fields: schemaFields, steps: data.formSchema?.steps ?? data.steps ?? [] })
      });
      const schema = Array.isArray(schemaRows) ? schemaRows[0] : schemaRows;
      await supabase('form_schema_versions', {
        method: 'POST', headers: { prefer: 'return=minimal' },
        body: JSON.stringify({ form_schema_id: schema.id, version: 1, fields: schemaFields })
      });
      await supabase(`campaigns?id=eq.${q(campaign.id)}`, {
        method: 'PATCH', headers: { prefer: 'return=minimal' },
        body: JSON.stringify({ landing_page_id: page.id, form_schema_id: schema.id })
      });
      campaign.landingPageId = page.id;
      campaign.formSchemaId = schema.id;
      return campaign;
    },

    async updateCampaign(id, patch = {}) {
      const normalized = normalizeCampaignPatch(patch);
      const body = {};
      if (normalized.slug !== undefined) body.slug = normalized.slug;
      if (normalized.name !== undefined) body.name = normalized.name;
      if (normalized.objective !== undefined) body.objective = normalized.objective;
      if (normalized.platform !== undefined) body.platform = normalized.platform;
      if (normalized.status !== undefined) body.status = normalized.status;
      if (normalized.offer !== undefined) body.offer = normalized.offer;
      if (normalized.tracking !== undefined) body.tracking = normalized.tracking;
      if (normalized.landingPageId !== undefined) body.landing_page_id = normalized.landingPageId;
      if (normalized.formSchemaId !== undefined) body.form_schema_id = normalized.formSchemaId;
      if (normalized.status === 'published') body.published_at = normalized.publishedAt ?? new Date().toISOString();
      if (normalized.status === 'archived') body.archived_at = normalized.archivedAt ?? new Date().toISOString();
      if (normalized.publishedAt !== undefined) body.published_at = normalized.publishedAt;
      if (normalized.archivedAt !== undefined) body.archived_at = normalized.archivedAt;
      body.updated_at = new Date().toISOString();
      const rows = await supabase(`campaigns?id=eq.${q(id)}`, { method: 'PATCH', body: JSON.stringify(body) });
      const updated = Array.isArray(rows) ? rows[0] : rows;
      return updated ? mapCampaign(updated) : null;
    },

    async deleteCampaign(id) {
      await supabase(`campaigns?id=eq.${q(id)}`, { method: 'DELETE' });
      return true;
    },

    async getLandingPage(campaignId, opts = {}) {
      const pages = await supabase(`landing_pages?select=*&campaign_id=eq.${q(campaignId)}&order=version.desc&limit=1`, { method: 'GET' });
      const page = pages?.[0];
      if (!page) return null;
      if (opts.version) {
        const versions = await supabase(`landing_page_versions?select=*&landing_page_id=eq.${q(page.id)}&version=eq.${opts.version}`, { method: 'GET' });
        if (!versions?.length) return null;
        return mapLandingPage(page, versions[0].content, versions[0].version);
      }
      if (opts.latest) {
        const versions = await supabase(`landing_page_versions?select=*&landing_page_id=eq.${q(page.id)}&order=version.desc&limit=1`, { method: 'GET' });
        if (!versions?.length) return null;
        return mapLandingPage(page, versions[0].content, versions[0].version);
      }
      // Published status lives on landing_pages; a published page's current
      // version is the published content.
      if (page.status === 'published') return mapLandingPage(page);
      return null;
    },

    async createLandingPage(campaignId, content, actor) {
      // Mirror lib/crm.js's adapter, with one correction: if a page already
      // exists for the campaign (e.g. a draft invisible to getLandingPage,
      // which only surfaces published content), save the content as a new
      // version on it instead of inserting a second, unreachable page row.
      const existing = await supabase(`landing_pages?select=*&campaign_id=eq.${q(campaignId)}&order=version.desc&limit=1`, { method: 'GET' });
      if (existing?.[0]) {
        return this.saveLandingPageVersion(existing[0].id, content || {}, actor || null, null);
      }
      const rows = await supabase('landing_pages', {
        method: 'POST',
        body: JSON.stringify({ campaign_id: campaignId, template: 'original-v1', content: content || {}, status: 'draft', version: 1 })
      });
      const page = Array.isArray(rows) ? rows[0] : rows;
      if (page) {
        await supabase('landing_page_versions', {
          method: 'POST', headers: { prefer: 'return=minimal' },
          body: JSON.stringify({ landing_page_id: page.id, version: 1, content: content || {}, created_by: actor || null, note: 'initial version' })
        });
      }
      return page || null;
    },

    async listLandingPageVersions(landingPageId) {
      const rows = await supabase(`landing_page_versions?select=*&landing_page_id=eq.${q(landingPageId)}&order=version.desc`, { method: 'GET' });
      return rows || [];
    },

    async saveLandingPageVersion(targetId, content, third, fourth) {
      const { actor, note, opts } = normalizePageVersionArgs(third, fourth);
      // Handler form: saveLandingPageVersion(pageId, content, actor, note)
      // — the page row is updated in place (content + version, status
      // unchanged), matching lib/crm.js's adapter and the admin-hub fake
      // store. Phase 2 form: saveLandingPageVersion(campaignId, content,
      // opts) — the row is touched only when opts.status === 'published',
      // so saving a draft never leaks draft content to the public page.
      let page;
      let byId = false;
      const byIdRows = await supabase(`landing_pages?select=*&id=eq.${q(targetId)}`, { method: 'GET' });
      if (byIdRows?.[0]) {
        page = byIdRows[0];
        byId = true;
      } else {
        const pages = await supabase(`landing_pages?select=*&campaign_id=eq.${q(targetId)}&order=version.desc&limit=1`, { method: 'GET' });
        page = pages?.[0];
        if (!page) {
          const rows = await supabase('landing_pages', {
            method: 'POST',
            body: JSON.stringify({ campaign_id: targetId, template: opts.template || 'original-v1', content: content || {}, status: 'draft', version: 0 })
          });
          page = Array.isArray(rows) ? rows[0] : rows;
        }
      }
      const versions = await supabase(`landing_page_versions?select=version&landing_page_id=eq.${q(page.id)}&order=version.desc&limit=1`, { method: 'GET' });
      const nextVersion = (versions?.[0]?.version || 0) + 1;
      await supabase('landing_page_versions', {
        method: 'POST', headers: { prefer: 'return=minimal' },
        body: JSON.stringify({ landing_page_id: page.id, version: nextVersion, content: content || {}, created_by: actor || null, note: note || opts.note || '' })
      });
      if (byId) {
        // Draft saves must not touch the published row content: the public
        // page keeps serving the published version until publishLandingPage.
        // Only an explicit publish rewrites the row's content/version/status.
        if (opts.status === 'published') {
          await supabase(`landing_pages?id=eq.${q(page.id)}`, {
            method: 'PATCH', headers: { prefer: 'return=minimal' },
            body: JSON.stringify({ content: content || {}, version: nextVersion, status: 'published', updated_at: new Date().toISOString() })
          });
        } else {
          await supabase(`landing_pages?id=eq.${q(page.id)}`, {
            method: 'PATCH', headers: { prefer: 'return=minimal' },
            body: JSON.stringify({ updated_at: new Date().toISOString() })
          });
        }
        return mapLandingPage({ ...page, version: nextVersion }, content || {}, nextVersion);
      }
      if (opts.status === 'published') {
        await supabase(`landing_pages?id=eq.${q(page.id)}`, {
          method: 'PATCH', headers: { prefer: 'return=minimal' },
          body: JSON.stringify({ content: content || {}, version: nextVersion, status: 'published', updated_at: new Date().toISOString() })
        });
        return mapLandingPage({ ...page, status: 'published', version: nextVersion }, content || {}, nextVersion);
      }
      return mapLandingPage(page, content || {}, nextVersion);
    },

    // Publish the LATEST version of a campaign's landing page (see the
    // local implementation above for the model). Supabase impl: points
    // the landing_pages row at the latest version row and marks it
    // published. Returns null when the campaign has no page/version.
    async publishLandingPage(campaignId) {
      const pages = await supabase(`landing_pages?select=*&campaign_id=eq.${q(campaignId)}&order=version.desc&limit=1`, { method: 'GET' });
      const page = pages?.[0];
      if (!page) return null;
      const versions = await supabase(`landing_page_versions?select=*&landing_page_id=eq.${q(page.id)}&order=version.desc&limit=1`, { method: 'GET' });
      const latest = versions?.[0];
      if (!latest) return null;
      await supabase(`landing_pages?id=eq.${q(page.id)}`, {
        method: 'PATCH', headers: { prefer: 'return=minimal' },
        body: JSON.stringify({ content: latest.content || {}, version: latest.version, status: 'published', updated_at: new Date().toISOString() })
      });
      return mapLandingPage({ ...page, status: 'published', version: latest.version }, latest.content || {}, latest.version);
    },

    async createFormSchema(campaignId, name, fields, steps, actor) {
      const existing = await supabase(`form_schemas?select=*&campaign_id=eq.${q(campaignId)}&order=version.desc&limit=1`, { method: 'GET' });
      if (existing?.[0]) return existing[0];
      const rows = await supabase('form_schemas', {
        method: 'POST',
        body: JSON.stringify({ campaign_id: campaignId, name: name || 'form', version: 1, fields: fields || [], steps: steps || [] })
      });
      const schema = Array.isArray(rows) ? rows[0] : rows;
      if (schema) {
        await supabase('form_schema_versions', {
          method: 'POST', headers: { prefer: 'return=minimal' },
          body: JSON.stringify({ form_schema_id: schema.id, version: 1, fields: fields || [], created_by: actor || null })
        });
      }
      return schema || null;
    },

    async saveFormSchemaVersion(formSchemaId, fields, steps, actor) {
      const rows = await supabase(`form_schemas?select=*&id=eq.${q(formSchemaId)}`, { method: 'GET' });
      const schema = rows?.[0];
      if (!schema) throw new Error('نموذج الطلب غير موجود.');
      const version = (schema.version || 1) + 1;
      await supabase('form_schema_versions', {
        method: 'POST', headers: { prefer: 'return=minimal' },
        body: JSON.stringify({ form_schema_id: formSchemaId, version, fields, created_by: actor || null })
      });
      const updated = await supabase(`form_schemas?id=eq.${q(formSchemaId)}`, {
        method: 'PATCH', headers: { prefer: 'return=representation' },
        body: JSON.stringify({ fields, steps: steps || schema.steps, version, updated_at: new Date().toISOString() })
      });
      const saved = Array.isArray(updated) ? updated[0] : updated;
      return saved || null;
    },

    async listFormSchemaVersions(formSchemaId) {
      const rows = await supabase(`form_schema_versions?select=*&form_schema_id=eq.${q(formSchemaId)}&order=version.desc`, { method: 'GET' });
      return rows || [];
    },

    async getFormSchema(campaignId, opts = {}) {
      const schemas = await supabase(`form_schemas?select=*&campaign_id=eq.${q(campaignId)}&order=version.desc&limit=1`, { method: 'GET' });
      const schema = schemas?.[0];
      if (!schema) return null;
      if (opts.version) {
        const versions = await supabase(`form_schema_versions?select=*&form_schema_id=eq.${q(schema.id)}&version=eq.${opts.version}`, { method: 'GET' });
        if (!versions?.length) return null;
        return mapFormSchema(schema, versions[0].fields, versions[0].version);
      }
      return mapFormSchema(schema);
    },

    async saveLead(lead) {
      const existing = await supabase(`leads?select=*&idempotency_hash=eq.${q(lead.idempotencyHash)}`, { method: 'GET' });
      if (existing?.length) return { record: mapLead(existing[0]), duplicate: true };
      const body = {
        id: lead.id, created_at: lead.createdAt, idempotency_hash: lead.idempotencyHash,
        encrypted: lead.encrypted, campaign_id: lead.campaignId || null,
        status: lead.status || 'new', phone_hash: lead.phoneHash || null,
        assigned_to: lead.assignedTo || null, follow_up_at: lead.followUpAt || null,
        score: lead.score ?? 0, score_reasons: lead.scoreReasons || [],
        attribution: lead.attribution || {}, form_schema_version: lead.formSchemaVersion ?? null
      };
      const rows = await supabase('leads', { method: 'POST', body: JSON.stringify(body) });
      const saved = Array.isArray(rows) ? rows[0] : rows;
      return { record: saved ? mapLead(saved) : { ...lead }, duplicate: false };
    },

    async listLeads(args = {}) {
      const { filters, page, pageSize } = normalizeListArgs(args);
      const params = [];
      if (filters.campaignId) params.push(`campaign_id=eq.${q(filters.campaignId)}`);
      if (filters.campaignIds?.length) params.push(`campaign_id=in.(${filters.campaignIds.map((v) => q(v)).join(',')})`);
      if (filters.status) params.push(`status=eq.${q(filters.status)}`);
      if (filters.assignedTo) params.push(`assigned_to=eq.${q(filters.assignedTo)}`);
      if (filters.scoreMin !== undefined && filters.scoreMin !== null) params.push(`score=gte.${q(filters.scoreMin)}`);
      if (filters.phoneHash) params.push(`phone_hash=eq.${q(filters.phoneHash)}`);
      if (filters.from) params.push(`created_at=gte.${q(dayStart(filters.from))}`);
      if (filters.to) params.push(`created_at=lte.${q(dayEnd(filters.to))}`);
      const base = params.length ? `${params.join('&')}&` : '';
      const offset = (Math.max(1, page) - 1) * pageSize;
      const rows = await supabase(`leads?select=*&${base}order=created_at.desc&limit=${pageSize}&offset=${offset}`, { method: 'GET' });
      const countRows = await supabase(`leads?select=id&${base}`, { method: 'GET' });
      return { leads: (rows || []).map(mapLead), total: (countRows || []).length, page: Math.max(1, page), pageSize };
    },

    async getLead(id) {
      const rows = await supabase(`leads?select=*&id=eq.${q(id)}`, { method: 'GET' });
      return rows?.length ? mapLead(rows[0]) : null;
    },

    async findLeadsByPhoneHash(phoneHash, { excludeLeadId, campaignId } = {}) {
      const rows = await supabase(
        `leads?select=id,created_at,campaign_id,status,phone_hash,assigned_to,follow_up_at,score,form_schema_version&phone_hash=eq.${q(phoneHash)}&order=created_at.desc`,
        { method: 'GET' },
      );
      return (rows || [])
        .filter((r) => (excludeLeadId === undefined || r.id !== excludeLeadId))
        .filter((r) => (campaignId === undefined || r.campaign_id === campaignId))
        .map(listSafeLeadRow);
    },

    async updateLead(id, patch = {}) {
      const normalized = normalizeLeadPatch(patch);
      const body = {};
      if (normalized.status !== undefined) body.status = normalized.status;
      if (normalized.campaignId !== undefined) body.campaign_id = normalized.campaignId;
      if (normalized.phoneHash !== undefined) body.phone_hash = normalized.phoneHash;
      if (normalized.assignedTo !== undefined) body.assigned_to = normalized.assignedTo;
      if (normalized.followUpAt !== undefined) body.follow_up_at = normalized.followUpAt;
      if (normalized.score !== undefined) body.score = normalized.score;
      if (normalized.scoreReasons !== undefined) body.score_reasons = normalized.scoreReasons;
      if (normalized.attribution !== undefined) body.attribution = normalized.attribution;
      if (normalized.formSchemaVersion !== undefined) body.form_schema_version = normalized.formSchemaVersion;
      const rows = await supabase(`leads?id=eq.${q(id)}`, { method: 'PATCH', body: JSON.stringify(body) });
      const updated = Array.isArray(rows) ? rows[0] : rows;
      return updated ? mapLead(updated) : null;
    },

    async addNote(leadId, second, third) {
      const { author, body } = normalizeNoteArgs(second, third);
      if (typeof body !== 'string' || !body.trim()) throw new Error('Note body is required.');
      const rows = await supabase('lead_notes', {
        method: 'POST',
        body: JSON.stringify({ lead_id: leadId, author, body: body.trim() })
      });
      const note = Array.isArray(rows) ? rows[0] : rows;
      return note ? { id: note.id, leadId: note.lead_id, author: note.author, body: note.body, createdAt: note.created_at, updatedAt: note.updated_at } : null;
    },

    async listLeadNotes(leadId) {
      const rows = await supabase(`lead_notes?select=*&lead_id=eq.${q(leadId)}&order=created_at.desc`, { method: 'GET' });
      return rows || [];
    },

    async addTag(leadId, tagName) {
      const name = typeof tagName === 'string' ? tagName.trim() : '';
      if (!name) throw new Error('Tag name is required.');
      const existing = await supabase(`lead_tags?select=id,name&name=eq.${q(name)}`, { method: 'GET' });
      let tag = existing?.[0];
      if (!tag) {
        const created = await supabase('lead_tags', {
          method: 'POST',
          body: JSON.stringify({ name }),
        });
        tag = Array.isArray(created) ? created[0] : created;
      }
      if (tag) {
        try {
          await supabase('lead_tag_links', {
            method: 'POST', headers: { prefer: 'return=minimal' },
            body: JSON.stringify({ lead_id: leadId, tag_id: tag.id }),
          });
        } catch (error) {
          // Re-tagging a lead with a tag it already has violates the
          // (lead_id, tag_id) primary key; that is a no-op, not an error.
          if (error.status !== 409) throw error;
        }
      }
      return tag || null;
    },

    async listLeadTags(leadId) {
      const links = await supabase(`lead_tag_links?select=tag_id&lead_id=eq.${q(leadId)}`, { method: 'GET' });
      if (!links?.length) return [];
      const ids = links.map((l) => l.tag_id);
      const tags = await supabase(`lead_tags?select=id,name&id=in.(${ids.map((v) => q(v)).join(',')})`, { method: 'GET' });
      // Tag names (strings), matching lib/crm.js's adapter, the admin-hub
      // fake store, and dashboard.js (which renders each entry as text).
      return (tags || []).map((t) => t.name);
    },

    async addEvent(leadId, second, third, fourth) {
      const { type, actor, payload } = normalizeEventArgs(second, third, fourth);
      if (typeof type !== 'string' || !type) throw new Error('Event type is required.');
      const rows = await supabase('lead_events', {
        method: 'POST',
        body: JSON.stringify({ lead_id: leadId, type, actor, payload })
      });
      const event = Array.isArray(rows) ? rows[0] : rows;
      return event ? { id: event.id, leadId: event.lead_id, type: event.type, actor: event.actor, payload: event.payload, createdAt: event.created_at } : null;
    },

    async listLeadEvents(leadId) {
      const rows = await supabase(`lead_events?select=*&lead_id=eq.${q(leadId)}&order=created_at.desc`, { method: 'GET' });
      return rows || [];
    },

    async listEvents({ from, to, leadIds } = {}) {
      // Mirrors lib/analytics-store.js: date-only bounds cover the whole
      // day; leadIds are chunked (PostgREST `in.(...)` lists get long).
      // Unlike that adapter, an explicitly empty leadIds array returns []
      // instead of every event in the range.
      if (Array.isArray(leadIds) && leadIds.length === 0) return [];
      let path = 'lead_events?select=id,lead_id,type,actor,payload,created_at&order=created_at.asc';
      if (from) path += `&created_at=gte.${q(dayStart(from))}`;
      if (to) path += `&created_at=lte.${q(dayEnd(to))}`;
      if (Array.isArray(leadIds) && leadIds.length > 0) {
        const rows = [];
        for (let i = 0; i < leadIds.length; i += 100) {
          const chunk = leadIds.slice(i, i + 100).map((v) => q(v)).join(',');
          rows.push(...await fetchAll(`${path}&lead_id=in.(${chunk})`));
        }
        return rows;
      }
      return fetchAll(path);
    },

    async getSetting(key) {
      const rows = await supabase(`settings?select=value&key=eq.${q(key)}`, { method: 'GET' });
      return rows?.[0]?.value ?? null;
    },

    async saveSetting(key, value) {
      const rows = await supabase(`settings?select=key&key=eq.${q(key)}`, { method: 'GET' });
      if (rows?.length) {
        await supabase(`settings?key=eq.${q(key)}`, {
          method: 'PATCH', headers: { prefer: 'return=minimal' },
          body: JSON.stringify({ value }),
        });
      } else {
        await supabase('settings', {
          method: 'POST', headers: { prefer: 'return=minimal' },
          body: JSON.stringify({ key, value }),
        });
      }
      return value;
    },

    async recordSpend(entry = {}) {
      const { campaignId, spendDate, platform: spendPlatform, spend, impressions, clicks, source } = normalizeSpendEntry(entry);
      if (!campaignId || !spendDate || !spendPlatform) throw new Error('campaignId, spendDate and platform are required.');
      const body = { campaign_id: campaignId, spend_date: spendDate, platform: spendPlatform, spend, impressions, clicks, source };
      try {
        const rows = await supabase('ad_spend', { method: 'POST', body: JSON.stringify(body) });
        const saved = Array.isArray(rows) ? rows[0] : rows;
        return saved ? mapSpend(saved) : null;
      } catch (error) {
        if (error.status !== 409) throw error;
        const rows = await supabase(`ad_spend?campaign_id=eq.${q(campaignId)}&spend_date=eq.${q(spendDate)}&platform=eq.${q(spendPlatform)}&source=eq.${q(source)}`, { method: 'PATCH', body: JSON.stringify({ spend, impressions, clicks }) });
        const updated = Array.isArray(rows) ? rows[0] : rows;
        return updated ? mapSpend(updated) : null;
      }
    },

    async listSpend({ campaignId, from, to } = {}) {
      const params = [];
      if (campaignId) params.push(`campaign_id=eq.${q(campaignId)}`);
      if (from) params.push(`spend_date=gte.${q(from)}`);
      if (to) params.push(`spend_date=lte.${q(to)}`);
      const query = params.length ? `${params.join('&')}&` : '';
      const rows = await supabase(`ad_spend?select=*&${query}order=spend_date.desc`, { method: 'GET' });
      return (rows || []).map(mapSpend);
    },

    async audit(first, second, third, fourth, fifth) {
      const { actor, action, entity, entityId, details } = normalizeAuditArgs(first, second, third, fourth, fifth);
      if (!action || !entity) throw new Error('Audit action and entity are required.');
      const rows = await supabase('audit_log', {
        method: 'POST',
        body: JSON.stringify({ actor, action, entity, entity_id: entityId, details })
      });
      const entry = Array.isArray(rows) ? rows[0] : rows;
      return entry ? { id: entry.id, actor: entry.actor, action: entry.action, entity: entry.entity, entityId: entry.entity_id, details: entry.details, createdAt: entry.created_at } : null;
    }
  };
}
