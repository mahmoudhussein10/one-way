import { createDataGateway } from './handler.js';

const keys=JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || '{}');
const serviceKey=keys.default || Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
Deno.serve(createDataGateway({
  // SHA-256 verifier only; the random credential is stored in Vercel, not source.
  tokenHash: '79dc26aae1a9f7ac06f4e8da9b903c6ccd2358a4ce661e70c301c0c4ec5de0c8',
  projectUrl: Deno.env.get('SUPABASE_URL') || '',
  serviceKey,
}));
