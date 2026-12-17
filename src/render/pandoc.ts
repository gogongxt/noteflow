import { spawn, execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import type { ChildProcess } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { BuildError } from '../core/util.ts';

// Markdown dialect contract: a new extension also needs a sanitize.ts
// whitelist entry and a test (see AGENTS.md). `[[abbrlink]]` is not a pandoc
// extension: postprocess expands it from the text, so `[[1]](url)` reference
// lists and pipe tables need no special casing.
const DIALECT = [
  'markdown',
  '+task_lists',
  '+footnotes',
  '+pipe_tables',
  '+fenced_divs',
  '+definition_lists',
  '+strikeout',
  '+mark',
  '+alerts',
  '+emoji',
  '+tex_math_dollars',
  '+autolink_bare_uris',
  '+smart',
  '+fenced_code_attributes',
  '+header_attributes',
  '+link_attributes',
  '+bracketed_spans',
  '+inline_code_attributes',
  '+table_attributes',
  '-implicit_figures',
  '-yaml_metadata_block',
  '-raw_tex',
  '-raw_attribute',
];
const FROM = DIALECT.join('');

const TO = 'html5';

interface PostResult {
  status: number;
  text: string;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

interface PandocInfo {
  version: string;
  hasServer: boolean;
}

export function pandocVersion(bin: string): PandocInfo {
  return parseVersion(execFileSync(bin, ['--version'], { encoding: 'utf8' }));
}

function parseVersion(out: string): PandocInfo {
  return { version: out.match(/^pandoc ([\d.]+)/m)?.[1] ?? '', hasServer: /\+server/.test(out) };
}

/** The builder's requirement, checked without blocking: `pandoc --version` is a
 *  process start of its own, so the server boots while it runs. */
function checkedVersion(bin: string): Promise<PandocInfo> {
  return promisify(execFile)(bin, ['--version'], { encoding: 'utf8' }).then(
    (r) => {
      const info = parseVersion(r.stdout);
      const major = Number(info.version.split('.')[0] || 0);
      if (!(major >= 3)) throw new BuildError(`pandoc too old: ${info.version}, need >= 3.0`);
      if (!info.hasServer) throw new BuildError(`pandoc ${info.version} lacks the +server feature`);
      return info;
    },
    () => {
      throw new BuildError(`pandoc not found: ${bin} (set PANDOC or the PANDOC_BIN env var)`);
    },
  );
}

interface ConvertResult {
  html: string | null;
  error?: string;
}

/** How a long-running process lends its pandoc server to the builds it spawns
 *  (startPandocHost): the port, and the version its binary was checked for. */
const SHARED_PORT = 'NOTEFLOW_PANDOC_PORT';
const SHARED_VERSION = 'NOTEFLOW_PANDOC_VERSION';

export class PandocServer {
  readonly bin: string;
  readonly timeoutMs: number;
  proc: ChildProcess | null = null;
  port: number | null = null;
  info: PandocInfo | null = null;
  /** The watcher's server, lent through the environment: used, never stopped here. */
  shared = false;
  /** Resolves with the exit code once a server of this process's own is gone. */
  readonly exited: Promise<number | null>;
  private serverExited: (code: number | null) => void = () => {};
  private cleanupHooked = false;

  constructor({ bin = process.env.PANDOC_BIN || 'pandoc', timeoutMs = 30_000 }: { bin?: string; timeoutMs?: number } = {}) {
    this.bin = bin;
    this.timeoutMs = timeoutMs;
    this.exited = new Promise((resolve) => (this.serverExited = resolve));
  }

  /** A fresh server takes more than a second to load the syntax highlighter, so
   *  the lent one is used when it answers. */
  async start(): Promise<this> {
    const lent = Number(process.env[SHARED_PORT]) || 0;
    if (lent && (await this.borrow(lent))) return this;
    const version = checkedVersion(this.bin);
    version.catch(() => {}); // awaited below, whoever fails first
    this.port = await freePort();
    // pandoc-server defaults its own request timeout to 2s (answering 503);
    // match the client timeout so a slow conversion under load is not cut off.
    const proc = spawn(this.bin, ['server', '--port', String(this.port), '--timeout', String(Math.max(1, Math.ceil(this.timeoutMs / 1000)))], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.proc = proc;
    let stderr = '';
    proc.stderr?.on('data', (d: Buffer) => (stderr += d.toString()));
    // Rejects as soon as the server is gone, before the health check can say so.
    const gone = new Promise<never>((_resolve, reject) => {
      proc.on('error', (err: NodeJS.ErrnoException) => {
        if (this.proc === proc) this.proc = null;
        reject(new BuildError(`pandoc server exited early: ${err.message}`));
      });
      proc.on('exit', (code) => {
        if (this.proc === proc) this.proc = null;
        this.serverExited(code);
        reject(new BuildError(`pandoc server exited early: ${stderr.trim()}`));
      });
    });
    gone.catch(() => {}); // reported through the race below
    this.hookSignals();

    const booted = (async (): Promise<void> => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        try {
          const res = await this.post({ text: 'ping', from: 'markdown', to: TO });
          if (res.status === 200) return;
          throw new BuildError(`pandoc server health check failed: HTTP ${res.status} ${res.text}`);
        } catch (err) {
          if (err instanceof BuildError) throw err;
          await new Promise((r) => setTimeout(r, 50));
        }
      }
      throw new BuildError(`pandoc server not ready within 10s: ${stderr.trim()}`);
    })();
    // Both are waited for, so a missing or old pandoc is named as such even
    // though its server fails to come up too.
    const [checked, up] = await Promise.allSettled([version, Promise.race([gone, booted])]);
    if (checked.status === 'rejected') {
      this.stop();
      throw checked.reason;
    }
    if (up.status === 'rejected') throw up.reason;
    this.info = checked.value;
    return this;
  }

  private async borrow(port: number): Promise<boolean> {
    const own = this.port;
    this.port = port;
    let up = false;
    try {
      up = (await this.post({ text: 'ping', from: 'markdown', to: TO }, 2_000)).status === 200;
    } catch {
      /* nothing answers there: a server of our own, then */
    }
    this.port = up ? port : own;
    this.shared = up;
    this.info = up ? { version: process.env[SHARED_VERSION] ?? '', hasServer: true } : null;
    return up;
  }

  private hookSignals(): void {
    if (this.cleanupHooked) return;
    this.cleanupHooked = true;
    process.once('exit', () => this.stop());
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
      process.once(sig, () => {
        this.stop();
        process.exit(130);
      });
    }
    process.once('uncaughtException', (err) => {
      this.stop();
      console.error(err);
      process.exit(1);
    });
  }

  private async post(payload: Record<string, unknown>, timeoutMs = this.timeoutMs): Promise<PostResult> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(`http://127.0.0.1:${this.port}/`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: ctrl.signal,
      });
      return { status: res.status, text: await res.text() };
    } finally {
      clearTimeout(timer);
    }
  }

  // 4xx aborts the build (builder configuration error); a 5xx while the server
  // is still alive is retried a couple of times — an empty-body 500 has been
  // observed as a one-off — before surfacing as a per-page conversion error.
  async convert(text: string, { sectionDivs = true } = {}): Promise<ConvertResult> {
    const payload: Record<string, unknown> = { text, from: FROM, to: TO, wrap: 'none' };
    if (sectionDivs) payload['section-divs'] = true;
    let res: PostResult;
    for (let attempt = 0; ; attempt++) {
      try {
        res = await this.post(payload);
      } catch (err) {
        const why = (err as Error).message;
        throw new BuildError(
          this.shared ? `the watcher's pandoc server (port ${this.port}) stopped answering: ${why}` : `pandoc request failed (timeout or process exited): ${why}`,
        );
      }
      if (res.status === 200) return { html: res.text };
      if (res.status >= 400 && res.status < 500) {
        throw new BuildError(`pandoc rejected the request (HTTP ${res.status}): ${res.text.trim()} — this is a builder configuration error`);
      }
      // An owned server with no process handle exited; a shared one has no
      // handle by design, so its 5xx answer is retried like any other.
      if (!this.shared && this.proc === null) {
        throw new BuildError(`pandoc server exited: ${res.text.trim()}`);
      }
      if (attempt >= 2) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    return { html: null, error: res.text.trim() || `HTTP ${res.status} (empty body)` };
  }

  async smokeTest(): Promise<void> {
    const bad = await this.post({ text: 'x', from: 'definitely-not-a-format', to: TO });
    if (bad.status !== 500) throw new BuildError(`pandoc server smoke test failed: a bad 'from' should return 500, got ${bad.status}`);
    const ok = await this.convert('## 冒烟\n\n- [x] t\n');
    const html = ok.html ?? '';
    if (!/<section[^>]+class="level2"/.test(html) || !html.includes('id="冒烟"')) {
      throw new BuildError(`pandoc server smoke test failed: section-divs not in effect (${JSON.stringify(html.slice(0, 120))})`);
    }
    if (!html.includes('type="checkbox"')) throw new BuildError('pandoc server smoke test failed: task_lists not in effect');
  }

  stop(): void {
    const p = this.proc;
    if (!p) return;
    this.proc = null;
    try {
      p.kill('SIGTERM');
      setTimeout(() => {
        if (p.exitCode == null && p.signalCode == null) p.kill('SIGKILL');
      }, 500).unref();
    } catch {
    }
  }

  async waitExit(timeoutMs = 2000): Promise<void> {
    const p = this.proc;
    if (!p) return;
    this.stop();
    const start = Date.now();
    while (p.exitCode === null && p.signalCode === null && Date.now() - start < timeoutMs) {
      await new Promise((r) => setTimeout(r, 20));
    }
  }
}

export interface PandocHost {
  port: number;
  version: string;
  /** Lends the server to a build: spawn the build with this added to its environment. */
  env: Record<string, string>;
  /** The server is gone; with how long it had been up. */
  exited: Promise<{ uptimeMs: number }>;
  stop(): void;
}

/** A pandoc server for the builds a long-running process spawns — the
 *  watcher's rebuilds — held by a child of that process (src/cli/pandoc-host.ts).
 *  The holder stops the server when this process goes, however it goes: their
 *  channel closes then. */
export function startPandocHost(cwd: string): Promise<PandocHost> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(cwd, 'src/cli/pandoc-host.ts')], { cwd, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    let upAt = 0;
    let settled = false;
    let serverPid = 0;
    // A killed holder leaves its server behind: that is taken here.
    const exited = new Promise<{ uptimeMs: number }>((done) =>
      child.on('exit', () => {
        if (serverPid) {
          try {
            process.kill(serverPid, 'SIGKILL');
          } catch {
            /* gone with its holder */
          }
        }
        done({ uptimeMs: upAt ? Date.now() - upAt : 0 });
      }),
    );
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    child.on('error', fail);
    child.on('exit', (code) => fail(new Error(`the pandoc holder exited (code ${code})`)));
    child.on('message', (msg: { port?: unknown; version?: unknown; pid?: unknown; error?: unknown } | null) => {
      if (settled) return;
      if (!msg || typeof msg.port !== 'number' || typeof msg.pid !== 'number') return fail(new Error(typeof msg?.error === 'string' ? msg.error : 'the pandoc holder reported no server'));
      settled = true;
      serverPid = msg.pid;
      upAt = Date.now();
      const version = typeof msg.version === 'string' ? msg.version : '';
      resolve({ port: msg.port, version, env: { [SHARED_PORT]: String(msg.port), [SHARED_VERSION]: version }, exited, stop: () => child.kill('SIGTERM') });
    });
  });
}
