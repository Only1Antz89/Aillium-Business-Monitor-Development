/**
 * Vertex AI Gemini client (`gemini-4-hydrogen` / `gemini-4-carbon`) on EU
 * endpoints (`eu` -> `aiplatform.eu.rep.googleapis.com`).
 * Enforces EU/UK residency, verified reasoning level (no silent downgrades),
 * and honest token usage reporting (`usageReported: false` when omitted).
 *
 * OWNER: Gemini
 */
import { GoogleAuth } from 'google-auth-library';
import type { ModelProfile } from '../../contracts/src/config.js';
import { VertexCallError } from './vertex-anthropic.js';

export interface VertexGeminiRequest {
  profile: ModelProfile;
  projectId: string;
  system: string;
  userPrompt: string;
  responseMimeType?: 'application/json' | 'text/plain';
  signal: AbortSignal;
}

export interface VertexGeminiResponse {
  text: string;
  usageReported: boolean;
  inputTokens: number | null;
  outputTokens: number | null;
  finishReason: string | null;
}

export interface VertexGeminiClient {
  generate(req: VertexGeminiRequest): Promise<VertexGeminiResponse>;
}

export function vertexGeminiEndpoint(projectId: string, location: string, modelId: string): string {
  const host = location === 'eu'
    ? 'https://aiplatform.eu.rep.googleapis.com'
    : `https://${location}-aiplatform.googleapis.com`;
  return `${host}/v1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(location)}/publishers/google/models/${encodeURIComponent(modelId)}:generateContent`;
}

export function buildVertexGeminiPayload(
  profile: ModelProfile,
  system: string,
  userPrompt: string,
  responseMimeType: 'application/json' | 'text/plain' = 'application/json',
) {
  if (profile.endpointLocation !== profile.requiredLocation) {
    throw new VertexCallError(
      'location_mismatch',
      `Endpoint location ${profile.endpointLocation} differs from required ${profile.requiredLocation}`,
      true,
    );
  }
  const loc = profile.endpointLocation;
  if (loc !== 'eu' && !loc.startsWith('europe-')) {
    throw new VertexCallError('non_eu_location', `Refusing non-EU/UK location ${loc}`, true);
  }
  if (profile.reasoningEffort === 'max' && !profile.allowMaxEffort) {
    throw new VertexCallError('max_effort_disabled', 'Maximum reasoning effort is disabled', true);
  }
  if (profile.reasoningEffort && profile.effortSupport === 'unverified') {
    throw new VertexCallError(
      'effort_unverified',
      `Reasoning effort "${profile.reasoningEffort}" has not been verified on ${profile.endpointLocation}`,
      true,
    );
  }

  return {
    systemInstruction: {
      parts: [{ text: system }],
    },
    contents: [
      {
        role: 'user',
        parts: [{ text: userPrompt }],
      },
    ],
    generationConfig: {
      maxOutputTokens: profile.maxOutputTokens,
      responseMimeType,
      ...(profile.reasoningEffort ? { thinkingConfig: { thinkingLevel: profile.reasoningEffort } } : {}),
    },
  };
}

export class HttpVertexGeminiClient implements VertexGeminiClient {
  private readonly auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] });

  async generate(req: VertexGeminiRequest): Promise<VertexGeminiResponse> {
    const payload = buildVertexGeminiPayload(
      req.profile,
      req.system,
      req.userPrompt,
      req.responseMimeType ?? 'application/json',
    );
    const url = vertexGeminiEndpoint(req.projectId, req.profile.endpointLocation, req.profile.modelId);

    const tokenClient = await this.auth.getClient();
    const tokenResp = await tokenClient.getAccessToken();
    const accessToken = tokenResp.token;
    if (!accessToken) {
      throw new VertexCallError('auth_failed', 'Unable to obtain Google Cloud access token for Vertex AI', true);
    }

    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: req.signal,
      });
    } catch (err) {
      throw new VertexCallError(
        'network_or_timeout',
        err instanceof Error ? err.message : 'Vertex Gemini request failed',
        false,
      );
    }

    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      const didNotExecute = res.status === 400 || res.status === 401 || res.status === 403 || res.status === 404;
      throw new VertexCallError(
        `vertex_http_${res.status}`,
        `Vertex Gemini HTTP ${res.status}: ${bodyText.slice(0, 300)}`,
        didNotExecute,
      );
    }

    const json = (await res.json()) as {
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string; thought?: boolean }> };
        finishReason?: string;
      }>;
      usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        thoughtsTokenCount?: number;
      };
    };

    const candidate = json.candidates?.[0];
    const text = (candidate?.content?.parts ?? [])
      .filter((p) => !p.thought && typeof p.text === 'string')
      .map((p) => p.text!)
      .join('\n');

    const um = json.usageMetadata;
    const hasPrompt = typeof um?.promptTokenCount === 'number' && Number.isFinite(um.promptTokenCount);
    const hasCandidates = typeof um?.candidatesTokenCount === 'number' && Number.isFinite(um.candidatesTokenCount);
    const hasThoughts = typeof um?.thoughtsTokenCount === 'number' && Number.isFinite(um.thoughtsTokenCount);
    const usageReported = hasPrompt && (hasCandidates || hasThoughts);

    return {
      text,
      usageReported,
      inputTokens: usageReported ? um!.promptTokenCount! : null,
      outputTokens: usageReported ? (um?.candidatesTokenCount ?? 0) + (um?.thoughtsTokenCount ?? 0) : null,
      finishReason: candidate?.finishReason ?? null,
    };
  }
}
