/** Errors with a stable code and HTTP status. Messages never include secrets or record contents. */
export class AppError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
    readonly details?: Array<{ path: string; message: string }>,
  ) {
    super(message);
  }
}

export const Errors = {
  unauthenticated: (msg = 'Authentication required') => new AppError('unauthenticated', 401, msg),
  forbidden: (msg = 'Not allowed') => new AppError('forbidden', 403, msg),
  notFound: (what = 'Record') => new AppError('not_found', 404, `${what} not found`),
  invalid: (msg: string, details?: Array<{ path: string; message: string }>) => new AppError('invalid_request', 400, msg, details),
  conflict: (msg: string) => new AppError('conflict', 409, msg),
  paused: (msg: string) => new AppError('paused', 423, msg),
  budget: (msg: string) => new AppError('budget_exhausted', 402, msg),
  rateLimited: () => new AppError('rate_limited', 429, 'Too many requests'),
  unavailable: (msg: string) => new AppError('unavailable', 503, msg),
};

export function zodDetails(error: { issues: Array<{ path: PropertyKey[]; message: string }> }) {
  return error.issues.slice(0, 50).map((i) => ({ path: i.path.map(String).join('.') || '(root)', message: i.message }));
}
