import { screenApplication } from '../eligibility.mjs';

// Scoring model — see docs/SCHEMA_CONTRACT.md ("Scoring model").
// Rules are DATA (scoring_rules.rules), never code. Operators:
//   eq, in, gte, lte, exists, missing.
// Score bands: 0-29 low, 30-59 medium, 60+ high — prioritization only.
//
// The score is NEVER a final lending decision. Every score output carries
// the disclaimer below, and final eligibility/approval stays under
// authorized human review.

export const SCORE_DISCLAIMER =
  'not a final lending decision; human review required.';

export function scoreBand(score) {
  if (score >= 60) return 'high';
  if (score >= 30) return 'medium';
  return 'low';
}

function lookupField(field, answers, leadMetadata) {
  if (!field || typeof field !== 'string') return undefined;
  const parts = field.split('.');
  const from = (obj) => parts.reduce((item, key) => item?.[key], obj);
  const inAnswers = from(answers || {});
  if (inAnswers !== undefined) return inAnswers;
  return from(leadMetadata || {});
}

function ruleMatches(rule, answers, leadMetadata) {
  const actual = lookupField(rule.field, answers, leadMetadata);
  switch (rule.operator) {
    case 'eq':
      return actual === rule.value;
    case 'in':
      return Array.isArray(rule.value) && rule.value.includes(actual);
    case 'gte':
      return typeof actual === 'number' && typeof rule.value === 'number' && actual >= rule.value;
    case 'lte':
      return typeof actual === 'number' && typeof rule.value === 'number' && actual <= rule.value;
    case 'exists':
      return actual !== undefined && actual !== null && actual !== '';
    case 'missing':
      return actual === undefined || actual === null || actual === '';
    default:
      return false;
  }
}

// scoreLead(leadMetadata, answers, rules, eligibilityRules)
//   leadMetadata: relational metadata (campaign_id, status, score inputs...)
//   answers:      decrypted applicant answers (single-lead context only)
//   rules:        scoring_rules.rules — [{code, field, operator, value, points, explanation}]
//   eligibilityRules: approved eligibility policy for eligibility.mjs, or
//     null when no policy is configured (the normal state until the owner
//     supplies approved rules).
//
// When no eligibility policy is configured, screenApplication() returns
// needs_manual_review / POLICY_NOT_CONFIGURED and the score is forced to 0:
// without an approved policy there is no basis to rank a lead, so the only
// honest output is "manual review required". Rule reasons are still listed
// (points shown as evaluated) but do not contribute to the returned score.
export function scoreLead(leadMetadata = {}, answers = {}, rules = [], eligibilityRules = null) {
  const screening = screenApplication(
    { ...(leadMetadata || {}), ...(answers || {}) },
    eligibilityRules,
  );
  const policyNotConfigured =
    screening.status === 'needs_manual_review' &&
    screening.reasonCodes.includes('POLICY_NOT_CONFIGURED');

  const ruleReasons = [];
  let rawScore = 0;
  for (const rule of Array.isArray(rules) ? rules : []) {
    if (!rule || typeof rule.code !== 'string') continue;
    const points = Number(rule.points) || 0;
    if (ruleMatches(rule, answers, leadMetadata)) {
      rawScore += points;
      ruleReasons.push({
        code: rule.code,
        points,
        explanation: rule.explanation || `Rule ${rule.code} matched.`,
      });
    }
  }

  const screeningReason = {
    code:
      screening.status === 'potentially_eligible'
        ? 'ELIGIBILITY_SCREEN_PASS'
        : screening.reasonCodes[0] || 'ELIGIBILITY_SCREEN',
    points: 0,
    explanation: screening.explanation,
  };

  if (policyNotConfigured) {
    return {
      score: 0,
      band: 'low',
      reasons: [
        {
          code: 'POLICY_NOT_CONFIGURED',
          points: 0,
          explanation:
            'No approved eligibility policy is configured; score withheld (0) — manual review required.',
        },
        ...ruleReasons,
      ],
      screening,
      disclaimer: SCORE_DISCLAIMER,
    };
  }

  const score = Math.max(0, Math.min(100, rawScore));
  return {
    score,
    band: scoreBand(score),
    reasons: [...ruleReasons, screeningReason],
    screening,
    disclaimer: SCORE_DISCLAIMER,
  };
}
