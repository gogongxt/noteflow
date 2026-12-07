// The webhook endpoint the notes host POSTs to when it wants an immediate poll
// instead of waiting for the interval. Off unless `sync.webhookSecret` is set.
// The daemon keeps polling regardless; this only shortens the latency.
import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

const MAX_BODY = 64 * 1024;
/** The path a webhook POSTs to (after the site's base path is stripped). */
export const WEBHOOK_PATH = '/__sync';

function tokenOf(req: IncomingMessage): string {
  const t = req.headers['x-webhook-token'];
  if (typeof t === 'string' && t) return t;
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) return auth.slice(7);
  return '';
}

function equal(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  // timingSafeEqual requires equal lengths; a token's length is not a secret,
  // so the early return leaks nothing worth guarding, and the compare itself is
  // constant-time.
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

/** Answer a `/__sync` request: 202 when the secret checks out and the poll is
 *  armed, 401 otherwise. Only the headers matter, so the body is drained (up to
 *  a cap) and never read. */
export function handleWebhook(
  req: IncomingMessage,
  res: ServerResponse,
  secret: string,
  trigger: () => void,
): void {
  const reply = (status: number, body: string, extra: Record<string, string> = {}): void => {
    if (res.headersSent) return;
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...extra });
    res.end(body);
  };
  let got = 0;
  req.on('data', (c: Buffer) => {
    got += c.length;
    // Drain, never buffer: a payload far past a normal webhook is refused, but
    // the response is still sent rather than the socket just dropping.
    if (got > MAX_BODY) reply(413, '413 Payload Too Large\n', { Connection: 'close' });
  });
  req.on('error', () => reply(400, '400 Bad Request\n'));
  req.on('end', () => {
    if (got > MAX_BODY) return; // already answered
    if (!equal(tokenOf(req), secret)) {
      reply(401, '401 Unauthorized\n', { 'WWW-Authenticate': 'Bearer' });
      return;
    }
    trigger();
    reply(202, '202 poll armed\n');
  });
}
