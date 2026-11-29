// lib/campaign-engine.js — campaign resolution, page loading, and lead
// attribution stamping. Pure logic over the store interface (lib/store.js),
// so the local server and the Vercel routes share it exactly.
import { phoneLookupHash } from './phone-lookup.js';

// Only these attribution keys are ever accepted from the client. Applicant
// answers are never part of attribution and are never sent to any ad platform.
export const ATTRIBUTION_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'fbclid', 'referrer'];

export function sanitizeAttribution(value) {
  const out = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const key of ATTRIBUTION_KEYS) {
    const raw = value[key];
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim().slice(0, 500);
    if (trimmed) out[key] = trimmed;
  }
  return out;
}

// Public campaign lookup: only `published` campaigns are visible to the
// public. Unknown slug, draft, paused, or archived campaign -> null (404).
export async function getPublishedCampaign(store, slug) {
  if (typeof slug !== 'string' || !slug) return null;
  const campaign = await store.getCampaignBySlug(slug);
  if (!campaign || campaign.status !== 'published') return null;
  return campaign;
}

// Loads the published landing-page version + form schema for a campaign.
// page is null when no published version exists; render falls back to the
// default (original) content in that case.
export async function getCampaignPage(store, campaign) {
  if (!campaign) return null;
  const [page, formSchema] = await Promise.all([
    store.getLandingPage(campaign.id).catch(() => null),
    store.getFormSchema(campaign.id).catch(() => null)
  ]);
  return { campaign, page, formSchema };
}

// Lead attribution: resolves the campaign for a submitted lead. A known slug
// resolves to its campaign (any status — the lead belongs to that campaign);
// an unknown, empty, or missing slug falls back to the `original` campaign
// so historical leads keep working.
export async function resolveCampaignForLead(store, campaignSlug) {
  if (typeof campaignSlug === 'string' && campaignSlug.trim()) {
    const found = await store.getCampaignBySlug(campaignSlug.trim());
    if (found) return found;
  }
  return store.getCampaignBySlug('original');
}

// Builds the metadata stamped on a lead record at submission time.
// Applicant answers stay in the encrypted blob; only metadata is returned
// here. phoneHash is '' (stored as null by callers) when no
// PHONE_LOOKUP_SECRET is configured, so submissions never fail for a
// missing lookup secret in dev.
export async function buildLeadMetadata(store, { campaignSlug, phone, attribution } = {}) {
  let campaign = null;
  try {
    campaign = await resolveCampaignForLead(store, campaignSlug);
  } catch {
    campaign = null;
  }
  const secret = process.env.PHONE_LOOKUP_SECRET || '';
  let phoneHashValue = '';
  if (secret && phone) {
    try {
      phoneHashValue = phoneLookupHash(phone, secret);
    } catch {
      phoneHashValue = '';
    }
  }
  let formSchemaVersion = null;
  if (campaign) {
    try {
      const schema = await store.getFormSchema(campaign.id);
      formSchemaVersion = schema?.version ?? null;
    } catch {
      formSchemaVersion = null;
    }
  }
  return {
    campaignId: campaign?.id ?? null,
    campaignSlug: campaign?.slug ?? 'original',
    phoneHash: phoneHashValue || null,
    attribution: sanitizeAttribution(attribution),
    formSchemaVersion
  };
}
