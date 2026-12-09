/**
 * Vertex AI Anthropic Messages client for Claude Opus 5.5 (`claude-opus-5-5`)
 * on EU multi-region endpoints (`eu` -> `aiplatform.eu.rep.googleapis.com`).
 * Enforces strict EU/UK residency and explicit reasoning effort (never `max`
 * unless `allowMaxEffort` is enabled; no silent downgrades).
 *
 * OWNER: Gemini
 */
import { GoogleAuth } from 'google-auth-library';
import type { ModelProfile } from '../../contracts/src/config.js';

export interface VertexAnthropicRequest {
  profile: ModelProfile;
  projectId: string;
  system: string;
  userPrompt: string;
  signal: AbortSignal;
}

export interface VertexAnthropicResponse {
  text: string;
  usageReported: boolean;
  inputTokens: number | null;
  outputTokens: number | null;
  stopReason: string | null;
}

export interface VertexAnthropicClient {
  generate(req: VertexAnthropicRequest): Promise<VertexAnthropicResponse>;
}

export class VertexCallError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly certainlyDidNotRun: boolean,
  ) {
    super(message);
  }
}

export function vertexAnthropicEndpoint(projectId: string, location: string, modelId: string): string {
  const host = location === 'eu'
    ? 'https://aiplatform.eu.rep.googleapis.com'
    : `https://${location}-aiplatform.googleapis.com`;
  return `${host}/v1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(location)}/publishers/anthropic/models/${encodeURIComponent(modelId)}:rawPredict`;
}

export function buildVertexAnthropicPayload(profile: ModelProfile, system: string, userPrompt: string) {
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
    anthropic_version: 'vertex-2023-10-16',
    max_tokens: profile.maxOutputTokens,
    thinking: { type: 'adaptive' },
    ...(profile.reasoningEffort ? { output_config: { effort: profile.reasoningEffort } } : {}),
    system,
    messages: [{ role: 'user', content: userPrompt }],
  };
}

export class HttpVertexAnthropicClient implements VertexAnthropicClient {
  private readonly auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] });

  async generate(req: VertexAnthropicRequest): Promise<VertexAnthropicResponse> {
    const payload = buildVertexAnthropicPayload(req.profile, req.system, req.userPrompt);
    const url = vertexAnthropicEndpoint(req.projectId, req.profile.endpointLocation, req.profile.modelId);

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
        err instanceof Error ? err.message : 'Vertex AI request failed',
        false,
      );
    }

    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      const didNotExecute = res.status === 400 || res.status === 401 || res.status === 403 || res.status === 404;
      throw new VertexCallError(
        `vertex_http_${res.status}`,
        `Vertex AI HTTP ${res.status}: ${bodyText.slice(0, 300)}`,
        didNotExecute,
      );
    }

    const json = (await res.json()) as {
      content?: Array<{ type: string; text?: string }>;
      usage?: { input_tokens?: number; output_tokens?: number };
      stop_reason?: string;
    };
    const text = (json.content ?? [])
      .filter((c) => c.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text!)
      .join('\n');

    const hasInput = typeof json.usage?.input_tokens === 'number' && Number.isFinite(json.usage.input_tokens);
    const hasOutput = typeof json.usage?.output_tokens === 'number' && Number.isFinite(json.usage.output_tokens);
    const usageReported = hasInput && hasOutput;

    return {
      text,
      usageReported,
      inputTokens: usageReported ? json.usage!.input_tokens! : null,
      outputTokens: usageReported ? json.usage!.output_tokens! : null,
      stopReason: json.stop_reason ?? null,
    };
  }
}
