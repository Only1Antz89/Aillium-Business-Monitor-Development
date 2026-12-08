/**
 * Structured logs in the Cloud Logging JSON shape (severity + message).
 * Never log tokens, secrets or record payloads.
 */
type Severity = 'DEBUG' | 'INFO' | 'NOTICE' | 'WARNING' | 'ERROR' | 'CRITICAL';

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
  child(fields: Record<string, unknown>): Logger;
}

const REDACT = /token|secret|password|authorization|apikey|api_key|credential/i;

function scrub(fields: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) out[k] = REDACT.test(k) ? '[redacted]' : v;
  return out;
}

export function createLogger(base: Record<string, unknown> = {}, sink: (line: string) => void = (l) => process.stdout.write(l + '\n')): Logger {
  const silent = process.env.ABMD_LOG_LEVEL === 'silent';
  const emit = (severity: Severity, message: string, fields: Record<string, unknown> = {}) => {
    if (silent) return;
    sink(JSON.stringify({ severity, message, time: new Date().toISOString(), ...scrub(base), ...scrub(fields) }));
  };
  return {
    debug: (m, f) => emit('DEBUG', m, f),
    info: (m, f) => emit('INFO', m, f),
    warn: (m, f) => emit('WARNING', m, f),
    error: (m, f) => emit('ERROR', m, f),
    child: (fields) => createLogger({ ...base, ...fields }, sink),
  };
}
