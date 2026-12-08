/**
 * Secret access. Values are read at use time and never logged or stored.
 * In Google Cloud this is Secret Manager (latest enabled version); locally
 * it reads ABMD_SECRET_<NAME> variables so tests need no cloud access.
 */
import { GoogleAuth } from 'google-auth-library';
import { Errors } from '../shared/errors.js';

export interface SecretAccessor {
  access(name: string): Promise<string>;
}

const NAME = /^[a-z][a-z0-9-]{2,62}$/;

export class EnvSecretAccessor implements SecretAccessor {
  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}
  async access(name: string) {
    if (!NAME.test(name)) throw Errors.invalid('Bad secret name');
    const value = this.env[`ABMD_SECRET_${name.replace(/-/g, '_').toUpperCase()}`];
    if (!value) throw Errors.unavailable(`Secret ${name} is not configured`);
    return value;
  }
}

export class SecretManagerAccessor implements SecretAccessor {
  private readonly auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] });
  constructor(private readonly projectId: string) {}
  async access(name: string) {
    if (!NAME.test(name)) throw Errors.invalid('Bad secret name');
    const client = await this.auth.getClient();
    const url = `https://secretmanager.googleapis.com/v1/projects/${this.projectId}/secrets/${name}/versions/latest:access`;
    const res = await client.request<{ payload?: { data?: string } }>({ url });
    const data = res.data.payload?.data;
    if (!data) throw Errors.unavailable(`Secret ${name} has no value`);
    return Buffer.from(data, 'base64').toString('utf8');
  }
}
