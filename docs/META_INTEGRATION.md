# Meta Integration — Read-Only Sync Design + Feasibility Report

**Status: DESIGN ONLY. No live connection exists. Nothing in this document
claims a working Meta connection, and no connection was attempted in Phase 4.**

- Date of research: 2026-11-29.
- Author: Phase 4 (advertising intelligence).
- Scope: what a future Meta app + Marketing API / Conversions API integration
  would need, how it would be built safely, and what is still unverified.
- Hard rules carried from the platform contract: no applicant answers are
  ever transmitted to Meta or any ad platform; the Pixel stays consent-gated
  and parameter-free; nothing is published to Meta without explicit owner
  approval.

## 1. Current status (honest)

- **No Meta app exists for this platform. No system-user token exists. No ad
  account is connected.** Spend data in this platform today comes only from
  manual entry (`POST /api/admin/spend`, `source='manual'`).
- **The owner's Facebook account link to Muse is blocked**
  (`FACEBOOK_ACCOUNT_LINK_REQUIRED` — the profile `Mahmoud Hussein` is in
  another Meta Account and cannot be added to a second one). That is a
  **separate Muse-connector issue, not this platform's integration**: fixing
  the Muse link does not connect an ad account to this platform, and
  connecting an ad account to this platform does not fix the Muse link.
- The wanted ad account sits on another page: the owner must be granted
  access via Business Settings. That grant, plus creating the Meta app
  below, is a **separate owner-authorized step** — it was not done here and
  must not be assumed done by any later phase.
- No credentials were requested, collected, or stored in this phase.

## 2. What a Meta app + Marketing API integration would need

### 2.1 Prerequisites (owner actions)

1. A Facebook account with admin access to the Business portfolio (Business
   Manager) that owns the ad account(s).
2. The ad account ID(s) — Ads Manager → account Settings → Account overview.
3. A Meta developer account (developers.facebook.com) and a **Business app**
   with the Marketing API product added. Use case for reporting: "Measure ad
   performance data with Marketing API"; for drafting ads: "Create & manage
   ads with Marketing API".
4. The app connected to the same Business portfolio (App Dashboard →
   Settings, or at creation).

### 2.2 Permissions and access tiers

| Permission | What it allows | This platform's use |
|---|---|---|
| `ads_read` | Read-only access to ad account data, including Insights | **Read-only sync** (Phase 4 target). Enough for reporting. |
| `ads_management` | Read + write: create/edit/pause/delete campaigns, ad sets, ads | **Drafting only** — create campaigns/ad sets/ads in `PAUSED` state. Never publish, never change a live budget, without explicit owner approval per change. |
| `business_management` | Read/manage business assets | Only if asset management is needed; not required for reporting. |

- **App Review is not required to read your own ad accounts.** Per Meta's
  authorization docs (as reported by multiple independent guides quoting
  Meta's pages, Nov 2026): business apps are automatically approved for
  **standard access** to `ads_read` / `ads_management`, and standard access
  is sufficient when the app only manages ad accounts you own. App Review
  (advanced access, per permission, with business verification and a
  screen-recorded justification) is required only when the app accesses ad
  accounts belonging to **other businesses** — e.g. an agency tool or SaaS
  product managing client accounts. One Way Finance manages its own
  accounts, so standard access is the expected path; if the platform ever
  manages client ad accounts, advanced access + App Review becomes
  mandatory first.
- **Access tiers (separate from permissions).** New apps start on **Limited
  Access** ("heavily rate-limited per ad account, for development only";
  reported cap: score 60 per ad account, a read call costs 1 point, then a
  300-second block). **Full Access** ("lightly rate limited"; reported cap
  9,000, 60-second block) is requested by clicking Upgrade once the app
  qualifies — reported qualification: at least 500 successful Marketing API
  calls in the last 15 days with an error rate under 15%. Plan the sync
  schedule around Limited Access until Full Access is granted.
- Graph API versions move: guides current Nov 2026 pin v26.0–v27.0. The
  sync must pin one version and be re-checked on Meta's changelog at build
  time; do not assume v27.0 is current when the work starts.

### 2.3 System-user token handling (server-side only)

- Automated pulls must use a **system user token**, not a personal user
  token: system users are non-human entities created in Business Settings →
  Users → System Users, exist independently of any individual's account, and
  their tokens do not expire the way personal tokens do (a "Never" expiry
  option is offered; access can still be revoked at any time).
- Create the system user with role **Employee** (not Admin — Admin could
  grant itself broader access later). Grant it **only the "View Performance"
  task** on the ad account for read-only sync; that task maps to `ads_read`
  and cannot edit a campaign, budget, or audience. For drafting, grant the
  minimum write task separately, on a **second** system user, so a reporting
  credential can never publish anything.
- **Storage:** server-side environment variables only, following the
  existing secret env pattern (`.env.example`: `ADMIN_TOKEN`,
  `LEADS_ENCRYPTION_KEY`, `PHONE_LOOKUP_SECRET`, `RATE_LIMIT_SECRET`):
  `META_SYSTEM_USER_TOKEN`, `META_APP_ID`, `META_APP_SECRET`,
  `META_AD_ACCOUNT_ID`, `META_PIXEL_ID` (dataset ID). Never in browser code,
  never in `dashboard.js`, never in git, never in a URL query string (tokens
  in query strings leak into proxy logs and browser history — use the
  `Authorization` header). Rotate by generating a new token and revoking the
  old one in Business Settings; revoking the system user does not touch any
  personal account.
- **Rate limits:** respect the access-tier caps above; a sync job that
  hammers the Insights endpoint will be blocked and can jeopardize Full
  Access qualification (error rate counts). Back off on 429s; never retry
  blindly.

### 2.4 Read-only sync design (proposed, not built)

1. Scheduled server-side job (Vercel Cron or equivalent — needs owner
   approval as a new scheduled job; no schedule is created here).
2. `GET /act_<AD_ACCOUNT_ID>/insights` with `fields=spend,impressions,
   clicks,actions,campaign_id,campaign_name,adset_id,ad_id` and
   `time_range` = yesterday (daily pull), `level=campaign` first, then
   `level=ad` only if ad-level rows are needed.
3. Upsert each row into `ad_spend` with `source='meta'`, keyed by the
   existing unique constraint `(campaign_id, spend_date, platform, source)`:
   Meta's `spend` for that date replaces the previous Meta row for that
   date (Insights numbers restate for ~28 days); **manual rows are never
   overwritten** — a manual row and a Meta row for the same day coexist
   under different `source` values, and the analytics layer must not
   double-count them (prefer `source='meta'` when present, else manual;
   that rule belongs in the sync + analytics code, not in the database).
4. Map Meta's campaign ID to the platform's `campaigns` row via
   `campaigns.tracking` (JSONB, e.g. `{"meta_campaign_id": "...",
   "meta_ad_account_id": "act_..."}`) — see §4. Spend for a Meta campaign
   with no mapped platform campaign is quarantined (logged, not imported)
   until a media buyer maps it in the dashboard.
5. Every sync run writes an `audit_log` row (actor = system user id,
   action `meta_sync`, counts imported/skipped/failed). Failures alert; a
   failed sync never fabricates spend — missing days simply show as missing.

## 3. Conversions API design (server-side events)

Purpose: report the `Lead` event from the server so Meta can measure and
optimise on conversions the browser Pixel may have missed — without ever
sending applicant answers.

- **Endpoint:** `POST https://graph.facebook.com/<api_version>/<DATASET_ID>/events`
  with the system-user (or dataset) access token. Batch up to 1,000 events
  per request; Meta recommends sending each event as soon as it occurs,
  ideally within an hour. `event_time` may be up to 7 days in the past —
  older events reject the whole request.
- **Event:** `event_name: "Lead"`, `action_source: "website"`,
  `event_source_url`: the landing-page URL, `event_id`: the platform's lead
  id (stable, unique per submission — generated at form-submit time and
  reused for the Pixel call). `event_time`: the submission's Unix timestamp.
- **User data — hashed identifiers ONLY:**
  - `ph`: SHA-256 of the phone, normalized as digits with country code and
    no leading `+` (e.g. `2010…`), hashed server-side. The platform already
    holds a secret-keyed HMAC phone hash for duplicate detection — that
    HMAC is **not** the CAPI value; CAPI needs Meta's specified SHA-256 of
    the normalized phone, computed separately, never stored in plaintext.
  - `em`: SHA-256 of the lowercased, trimmed email — **not available**: the
    current form collects name + phone only and no email. Do **not** add an
    email field to the form just for matching.
  - `fbc` / `fbp`: sent **unhashed** (Meta rejects hashed click/browser
    identifiers); `fbc` rebuilt from a captured `fbclid` as
    `fb.1.<event_time_ms>.<fbclid>` when no `_fbc` cookie exists.
  - `client_ip_address` / `client_user_agent`: sent as-is (not hashed) when
    available; only include the IP if the platform's privacy policy covers
    it — otherwise omit.
  - **NEVER sent:** work details, work address, employment sector/role,
    credit history, name, or any other applicant financing answer — not in
    `user_data`, not in `custom_data`, not in any event parameter. No
    `value`/`currency` is sent either: there is no reliable revenue per lead
    at submit time, and inventing one would corrupt both ROAS and
    optimisation.
- **Deduplication against the Pixel:** the Pixel and CAPI must send the
  **same `event_name` and the same `event_id`**; Meta keeps the first copy
  of a given (`event_id`, `event_name`) pair for 48 hours and discards later
  copies. The Pixel call today is parameter-free and consent-gated; when
  CAPI is built, the Pixel `Lead` call must be extended to pass the same
  `eventID` (currently it sends none — the dedup key does not exist yet).
  Fallback dedup on `event_name` + `fbp`/`external_id` only works when the
  browser event arrives first — do not rely on it.
- **Testing:** send first with a `test_event_code` and verify in Events
  Manager → Test Events that the Pixel and server events for one submission
  show the same `event_name` and `event_id`, and check the Event Match
  Quality score per event. No production CAPI traffic before that check
  passes.
- **Gating:** CAPI is a **separately authorized step** (owner approval +
  privacy-policy coverage for hashed identifiers). Building it also
  requires re-checking Meta's then-current data-sharing rules for financial
  services — see §5: third-party reports in late 2026 describe Meta
  restricting Pixel/CAPI tracking for sensitive categories including
  finance. If those restrictions apply to this account, CAPI for `Lead`
  events may be blocked outright, and the design above must not be built.

## 4. Attribution mapping

- **What already exists:** on submit, the form sends UTM params / `fbclid` /
  referrer into `leads.attribution` (metadata only — contract §Public
  routing). `campaigns.tracking` (JSONB) is the place to store the Meta-side
  ids for a campaign.
- **The gap:** Meta does not put campaign/ad set/ad IDs in the landing-page
  URL by default, and `fbclid` cannot be resolved to a campaign through the
  API. So attribution cannot be derived from `fbclid` alone.
- **Recommended practice (to implement when ads are built):** set URL
  parameters on every Meta ad to carry the Meta ids through to the landing
  page, e.g.
  `utm_source=facebook&utm_medium=cpc&utm_campaign={{campaign.id}}&utm_content={{ad.id}}`
  (Meta's dynamic URL parameters), plus `utm_term={{adset.id}}` if ad-set
  level reporting is needed. The platform stores those values verbatim in
  `leads.attribution`; the analytics layer then joins
  `attribution.utm_campaign` → `campaigns.tracking.meta_campaign_id`.
- **What must not be done:** do not guess the campaign from spend-date
  proximity, do not backfill attribution from Insights aggregates, and do
  not send attribution data back to Meta as custom parameters.

## 5. Financial-services advertising policy notes (Egypt)

> Read this section as a research summary, not legal advice. Meta changes
> these pages without notice; the owner (or counsel) must check the current
> text in Ads Manager / Transparency Center before running any ad.

### 5.1 What the sources agree on

- **Special Ad Category.** Ads for financial products and services
  (credit cards, loans, mortgages, insurance, investment products,
  banking) must declare the **"Financial products and services"** special
  ad category. Once declared, targeting is restricted: no targeting by age
  or gender, no small-area / ZIP-code location targeting (broader areas
  with a minimum radius), reduced detailed targeting, and **no lookalike
  audiences**. Audiences are effectively 18+ (Egypt is listed among the
  countries with an 18+ floor for such ads).
- **Prohibited outright (all markets):** payday loans, pay-slip advances,
  bail bonds, **short-term loans of 90 days or less**, penny/bidding-fee
  auctions, binary options, initial coin offerings, contract-for-difference
  (CFD) trading, and misleading student-loan consolidation/forgiveness
  services. **Guaranteed or risk-free returns, get-rich-quick / unrealistic
  income promises, and past performance used to imply future results are
  prohibited**; so is calling out a person's financial hardship and using
  unverified celebrity endorsements.
- **Disclosures:** credit ads must carry the material terms — representative
  APR, significant fees, where the full terms live, and eligibility
  language. Omitting key information (fees, terms, risks) can itself get
  the ad removed as misleading. Never promise approval.
- **Lead ads:** Meta's policy requires **prior written permission** before a
  lead form asks about financial information (credit score, income, net
  worth, debt) or insurance information. The platform's own form collects
  work/credit details — that collection happens on One Way's site, not in
  a Meta lead form, but any future Meta native lead form must go through
  that permission step first.
- **Identity / authorization:** third-party reports of Meta's Transparency
  Center text as of late Oct–Nov 2026 state that advertisers promoting
  financial products and services are **required to verify their business
  and/or individual identity**, and may be required to demonstrate
  appropriate authorization from the relevant regulatory authorities on
  request. For US audiences, investment products additionally require an
  accredited brokerage or licensed financial advisor verified through
  Meta's financial-services verification process. Outside the US, Meta says
  advertisers "may be required to be licensed in the country they are
  targeting" — which, for Egypt, points at the Financial Regulatory
  Authority (FRA) and any applicable Egyptian licensing for the financing
  activity itself. No Egyptian licence is claimed or verified in this
  document.

### 5.2 What I could and could not verify

**Verified (for this report, 2026-11-29):**

- The `ads_read` / `ads_management` split, standard access covering your
  own accounts without App Review, system-user tokens as the server-side
  credential, and the Limited/Full access tiers are corroborated by
  several independent guides published Nov 2026, each quoting Meta's own
  developer docs (Marketing API Get Started / Authorization / Rate
  Limiting). The guides agree with each other on every material point.
- The CAPI mechanics in §3 (endpoint, 7-day `event_time` limit, 1,000-event
  batches, 48-hour (`event_id`, `event_name`) dedup window, SHA-256
  normalization rules, `fbc`/`fbp` unhashed) are corroborated by multiple
  independent implementations verified against Meta's docs in Sep–Nov 2026.
- The prohibited-products list and the Special Ad Category targeting limits
  are corroborated across Meta-policy summaries dated Oct–Nov 2026 and
  are consistent with Meta's Transparency Center "Advertising Standards"
  pages as quoted in those summaries.

**NOT verified — do not rely on this document for these:**

- **Meta's own pages were not read directly.** This subagent has no live
  browser; Meta's developer docs and Transparency Center pages were
  reached only through secondary sources quoting them. Exact current
  wording, and any change after the sources' check dates (latest: Nov 2026),
  is unverified.
- **Egypt-specific rules.** I could not verify from Meta's own pages
  whether the Special Ad Category enforcement, the 18+ floor, the identity
  verification requirement, or any licensing/authorization requirement
  applies identically to ads **targeted at Egypt** (most of the detailed
  wording found is US-framed). Egypt-specific licensing (FRA) requirements
  for advertising financing products were not verified at all.
- **The late-Oct 2026 tightening.** Several Nov 2026 sources report Meta
  expanding restrictions for finance (identity verification mandate dated
  26–29 Oct 2026; reported blocks on Pixel/CAPI tracking for sensitive
  categories). I could not confirm the scope or current text of those
  changes from Meta directly, and one source notes Meta blocks automated
  reading of its policy pages. Treat the Oct 2026 changes as **reported,
  not confirmed**, and re-check in Ads Manager before building CAPI.
- **No Egyptian legal advice is given here.** Whether One Way Finance's
  specific financing products may be advertised, and under which Egyptian
  licence/disclaimer, needs a direct check with the FRA / counsel.

## 6. What remains before any connection (checklist for the owner)

1. [ ] Resolve the Muse Facebook-link block separately (or accept it and
       work in Business Manager directly) — owner / Meta support.
2. [ ] Owner granted access to the ad account via Business Settings.
3. [ ] Owner approves the Meta app + system-user approach and the
       `ads_read`-only scope (drafting needs a second, separate approval).
4. [ ] Owner approves the env-var secret pattern and who holds the token.
5. [ ] Owner approves a sync schedule (and the Vercel Cron, if used).
6. [ ] Owner approves CAPI separately, after the §5.2 re-check and after
       privacy-policy coverage for hashed identifiers is confirmed.
7. [ ] Re-verify §2–§5 against Meta's live docs at build time (versions,
       tiers, policy text) — this document will be stale by then.

## Sources

Meta's own documentation is cited by location (not linked verbatim — the
live pages could not be opened from this environment; verify at build time):

- Meta for Developers — Marketing API: Get Started; Authorization
  (Standard vs Advanced Access); Rate Limiting; Insights API reference.
  (developers.facebook.com/docs/marketing-api/…)
- Meta for Developers — Conversions API: Using the API; Server Event
  reference; Customer Information Parameters; Deduplication.
  (developers.facebook.com/docs/marketing-api/conversions-api/…)
- Meta Transparency Center — Advertising Standards: Financial and Insurance
  Products and Services; Prohibited Financial Products and Services;
  Discriminatory Practices (Special Ad Categories).
  (transparency.meta.com/policies/ad-standards/…)

Secondary sources consulted 2026-11-29 (each quoting Meta's pages above):

- https://tofuads.com/resources/meta-marketing-api-access-own-ad-accounts
- https://skaler.app/blog/meta-marketing-api
- https://adlibrary.com/posts/meta-ads-api-integration-guide
- https://github.com/syutolee/digital-marketing-skills-pack/blob/HEAD/shared/references/mcp-setup/meta.md
- https://www.saaspro.dev/docs/integrations/meta
- https://www.takat.ai/insights/meta-conversions-api-first-party-data
- https://www.upstackdata.com/integrations/meta-ads-capi
- https://adtrend.io/blog/prop-firm-advertising-rules/
- https://www.hellowarrant.com/regulations/meta-instagram-facebook-meta-advertising-standards-prohibited-financial-products-and-services
- https://roaspig.com/blog/financial-services-restrictions-meta-ads/
- https://wrappedagency.co.uk/blog/metas-fintech-ad-restrictions/
- https://cadimar.net/blogs/meta-special-ad-categories
- https://strategicaiarchitects.com/post/insurance-agency-facebook-ads-rejected/
- https://glp1.partners/advertisers/meta-agency-accounts/finance-insurance
- https://www.adaccountshield.com/meta-ad-rejected/financial-income-claims
