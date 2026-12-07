// `--dev`: the preview tells its open pages when a rebuild has landed, and a
// small script reloads them. dist/ is not touched — the script tag is injected
// as a page is served — so a previewed output is still the one to deploy.
import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';

const CLIENT = fs.readFileSync(new URL('./reload-client.js', import.meta.url), 'utf8');
const POLL_MS = 300;

export class Reload {
  private readonly buildInfo: string;
  private clients = new Set<ServerResponse>();
  private buildId = '';
  /** mtime and size of build-info.json as last read; the file is parsed only when they move. */
  private seen = '';

  constructor(root: string) {
    this.buildInfo = path.join(root, 'build-info.json');
    this.check();
    // A poll rather than a watch: a finished build replaces the file by rename,
    // and the output directory itself may be removed and rebuilt under us.
    setInterval(() => this.check(), POLL_MS).unref();
  }

  /** `pathname` already has the base path removed. */
  handle(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
    if (pathname !== '/__reload.js' && pathname !== '/__reload') return false;
    if (pathname === '/__reload.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end(req.method === 'HEAD' ? undefined : CLIENT);
      return true;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Accel-Buffering': 'no',
    });
    res.write(`retry: 1000\nevent: hello\ndata: ${JSON.stringify({ id: this.buildId })}\n\n`);
    this.clients.add(res);
    // Proxies and browsers drop an idle stream; a comment line keeps it open.
    const heartbeat = setInterval(() => res.write(': keep-alive\n\n'), 25_000);
    req.on('close', () => {
      clearInterval(heartbeat);
      this.clients.delete(res);
    });
    return true;
  }

  inject(html: string, base: string): string {
    const at = html.lastIndexOf('</body>');
    return at < 0 ? html : `${html.slice(0, at)}<script src="${base}/__reload.js" defer></script>${html.slice(at)}`;
  }

  private check(): void {
    let key: string;
    try {
      const st = fs.statSync(this.buildInfo);
      key = `${st.mtimeMs}:${st.size}`;
    } catch {
      return;
    }
    if (key === this.seen) return;
    this.seen = key;
    let id: unknown;
    try {
      id = JSON.parse(fs.readFileSync(this.buildInfo, 'utf8')).buildId;
    } catch {
      return;
    }
    if (typeof id !== 'string' || id === this.buildId) return;
    this.buildId = id;
    for (const res of this.clients) res.write(`event: build\ndata: ${JSON.stringify({ id })}\n\n`);
  }
}
