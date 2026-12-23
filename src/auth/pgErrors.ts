/**
 * Platform sweep 2 (2026-12-22, group ps) — two small helpers for node-postgres errors.
 *
 * railway-live-errors-4: the pool 'error' handler logged the raw error. pg-pool sets
 * `err.client` on an idle client's error before it emits, so console.error's inspector
 * printed the whole Client: connectionParameters (host, user, database, port),
 * processID and the backend cancel key (secretKey) — about 120 log lines per event in
 * Railway's retained log stream. pgErrorLogText keeps the SQLSTATE code, the severity
 * and the message only, with the connection's host / user / database / password (read
 * from DATABASE_URL) and any IPv4 address masked. Never pass a raw pg error to console.
 *
 * railway-live-errors-2: isTransientPgError says whether an error is a connection /
 * acquire / timeout / shutdown failure (worth a bounded retry of an idempotent write).
 */

const MAX_MESSAGE_CHARS = 300;

function connectionSecrets(dbUrl: string | undefined): string[] {
  if (!dbUrl) return [];
  try {
    const u = new URL(dbUrl);
    const dec = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };
    return [u.hostname, dec(u.username), dec(u.password), dec(u.pathname.replace(/^\//, ''))]
      .filter((s) => typeof s === 'string' && s.length >= 3);
  } catch {
    return [];
  }
}

/** The ONE log text of a pg error: `code=… severity=… message=…` (masked, capped). */
export function pgErrorLogText(err: unknown, dbUrl: string | undefined = process.env.DATABASE_URL): string {
  const e = (err && typeof err === 'object' ? err : {}) as { code?: unknown; severity?: unknown; message?: unknown };
  const code = typeof e.code === 'string' || typeof e.code === 'number' ? String(e.code) : '';
  const severity = typeof e.severity === 'string' ? e.severity : '';
  let message = typeof e.message === 'string' ? e.message : typeof err === 'string' ? err : '';
  for (const s of connectionSecrets(dbUrl)) message = message.split(s).join('[redacted]');
  message = message.replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, '[addr]');
  if (message.length > MAX_MESSAGE_CHARS) message = `${message.slice(0, MAX_MESSAGE_CHARS)}...`;
  return `code=${code || '-'} severity=${severity || '-'} message=${message || '-'}`;
}

/** SQLSTATE / errno codes of a failure that may pass on its own (connection, timeout, shutdown, lock). */
const TRANSIENT_CODES = new Set([
  '57014',                                     // query_canceled (statement_timeout)
  '57P01', '57P02', '57P03',                   // admin / crash shutdown, cannot connect now
  '08000', '08001', '08003', '08004', '08006', // connection exceptions
  '53300',                                     // too_many_connections
  '40001', '40P01',                            // serialization failure, deadlock (the transaction rolled back)
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN',
]);
/** node-postgres / pg-pool messages of the same class (they carry no code). */
const TRANSIENT_MESSAGE = /timeout exceeded when trying to connect|Connection terminated|Query read timeout|timeout expired|Client has encountered a connection error|Connection is closed|statement timeout/i;

export function isTransientPgError(err: unknown): boolean {
  const e = (err && typeof err === 'object' ? err : {}) as { code?: unknown; message?: unknown };
  if (typeof e.code === 'string' && TRANSIENT_CODES.has(e.code)) return true;
  return typeof e.message === 'string' && TRANSIENT_MESSAGE.test(e.message);
}

/** Messages of a timeout of a query that was already running on a connection. */
const QUERY_TIMEOUT_MESSAGE = /Query read timeout|statement timeout/i;

/**
 * Platform sweep 2 review (railway-live-errors-2) — a timeout of a query that was
 * already running on a server connection: node-postgres's query_timeout ("Query read
 * timeout": the server may still be running the query, and the ROLLBACK queues behind
 * it) or the server's statement_timeout / a cancel (57014). Such an attempt held a pool
 * connection for the whole timeout (about 8-16 s), so a retry of it is expensive while
 * the DB is slow. An acquire / connect failure (also transient) held none.
 */
export function isQueryTimeout(err: unknown): boolean {
  const e = (err && typeof err === 'object' ? err : {}) as { code?: unknown; message?: unknown };
  if (e.code === '57014') return true;
  return typeof e.message === 'string' && QUERY_TIMEOUT_MESSAGE.test(e.message);
}
