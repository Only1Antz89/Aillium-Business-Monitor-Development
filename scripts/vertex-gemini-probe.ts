/**
 * One-off EU probe for a Gemini model profile (brief section 16: effort
 * support must be proven by a real call before a profile can be enabled).
 *
 * It makes at most three tiny calls (a few hundred tokens, well under 1p each)
 * to the profile's model on its own endpoint location, and never falls back
 * to another model, region or effort:
 *   1. the profile's reasoning level        -> must succeed
 *   2. an invalid reasoning level           -> must be rejected (proves the field is read)
 *   3. `low`, for comparison of thought tokens (informational)
 *
 * Usage (from a machine with gcloud signed in to the ABMD project):
 *   ABMD_ENV=gcp-dev ABMD_GCP_PROJECT_ID=aillium-abmd-dev \
 *     ACCESS_TOKEN="$(gcloud auth print-access-token)" \
 *     npx tsx scripts/vertex-gemini-probe.ts gemini-daily
 *
 * It prints a JSON verdict. Only `verdict: "verified"` justifies setting
 * `effortSupport: "verified"` in the profile.
 */
import { loadConfig } from '../services/shared/config.js';

const profileId = process.argv[2];
const token = process.env.ACCESS_TOKEN;
if (!profileId || !token) {
  console.error('Usage: ACCESS_TOKEN=... tsx scripts/vertex-gemini-probe.ts <profileId>');
  process.exit(2);
}

const cfg = loadConfig().config;
const profile = cfg.modelProfiles.find((p) => p.profileId === profileId);
if (!profile) throw new Error(`No profile ${profileId} in ${cfg.name}`);
if (profile.provider !== 'vertex-gemini') throw new Error(`${profileId} is not a Vertex Gemini profile`);
if (profile.endpointLocation !== profile.requiredLocation) throw new Error('Endpoint and required location differ; refusing');
const loc = profile.endpointLocation;
if (loc !== 'eu' && !loc.startsWith('europe-')) throw new Error(`Refusing non-EU/UK location ${loc}`);
if (!profile.reasoningEffort) throw new Error('Profile has no reasoning level to verify');

const host = loc === 'eu' ? 'https://aiplatform.eu.rep.googleapis.com' : `https://${loc}-aiplatform.googleapis.com`;
const url = `${host}/v1/projects/${encodeURIComponent(cfg.gcp!.projectId)}/locations/${encodeURIComponent(loc)}/publishers/google/models/${encodeURIComponent(profile.modelId)}:generateContent`;

async function call(level: string) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: 'In one short sentence: is 391 a prime number? Answer yes or no first.' }] }],
      generationConfig: { maxOutputTokens: 512, thinkingConfig: { thinkingLevel: level } },
    }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    modelVersion?: string;
    usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
    error?: { message?: string; status?: string };
  };
  return { level, status: res.status, modelVersion: body.modelVersion ?? null, usage: body.usageMetadata ?? null, error: body.error?.message ?? null };
}

const wanted = await call(profile.reasoningEffort);
const invalid = await call('not-a-level');
const low = wanted.status === 200 ? await call('low') : null;

const verified = wanted.status === 200 && invalid.status === 400 && wanted.usage !== null;
console.log(
  JSON.stringify(
    {
      environment: cfg.name,
      profileId,
      modelId: profile.modelId,
      location: loc,
      reasoningEffort: profile.reasoningEffort,
      verdict: verified ? 'verified' : 'not_verified',
      checkedAt: new Date().toISOString(),
      calls: [wanted, invalid, low].filter(Boolean),
      note: 'Usage is billed per the profile pricing; usage missing from a 200 response means the call is NOT verified.',
    },
    null,
    2,
  ),
);
process.exit(verified ? 0 : 1);
