// Password hashing, TOTP and auth configuration. node:crypto only.
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { BuildError } from './util.ts';

const scryptAsync = promisify(crypto.scrypt) as (password: string, salt: Buffer, keylen: number, options: crypto.ScryptOptions) => Promise<Buffer>;

export interface AuthConfig {
  passwordHash: string;
  totpSecret?: string;
  totpIssuer?: string;
  totpAccount?: string;
  sessionHours?: number;
  rememberDays?: number;
  maxAttempts?: number;
  windowMinutes?: number;
}

/** Validated settings with defaults applied. */
export interface ResolvedAuth {
  passwordHash: string;
  totpSecret: string | null;
  totpIssuer: string;
  totpAccount: string;
  sessionHours: number;
  rememberDays: number;
  maxAttempts: number;
  windowMinutes: number;
}

export const SCRYPT_N = 16384;
export const SCRYPT_R = 8;
export const SCRYPT_P = 1;
const KEY_LEN = 64;
const SALT_LEN = 16;
const MAXMEM = 128 * 1024 * 1024;

interface ParsedHash {
  N: number;
  r: number;
  p: number;
  salt: Buffer;
  hash: Buffer;
}

const B64 = /^[A-Za-z0-9+/]+=*$/;

/** Parse `scrypt$N$r$p$salt$hash`; null when malformed or outside safe bounds
 *  (a config-supplied N of 2^30 would be a memory bomb). */
export function parseScryptHash(encoded: unknown): ParsedHash | null {
  if (typeof encoded !== 'string') return null;
  const parts = encoded.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return null;
  const [N, r, p] = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
  if (!Number.isInteger(N) || N < 1024 || N > 1 << 18 || (N & (N - 1)) !== 0) return null;
  if (!Number.isInteger(r) || r < 1 || r > 32) return null;
  if (!Number.isInteger(p) || p < 1 || p > 16) return null;
  if (!B64.test(parts[4]) || !B64.test(parts[5])) return null;
  let salt: Buffer;
  let hash: Buffer;
  try {
    salt = Buffer.from(parts[4], 'base64');
    hash = Buffer.from(parts[5], 'base64');
  } catch {
    return null;
  }
  if (salt.length < 8 || salt.length > 64 || hash.length < 16 || hash.length > 128) return null;
  return { N, r, p, salt, hash };
}

/** Hash a password for `auth.passwordHash`. */
export function hashPassword(password: string, opts: { N?: number; r?: number; p?: number } = {}): string {
  const N = opts.N ?? SCRYPT_N;
  const r = opts.r ?? SCRYPT_R;
  const p = opts.p ?? SCRYPT_P;
  const salt = crypto.randomBytes(SALT_LEN);
  const hash = crypto.scryptSync(password, salt, KEY_LEN, { N, r, p, maxmem: MAXMEM });
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

/** Constant-time check of a password against an encoded hash. Async so a login
 *  attempt does not block the event loop. */
export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const parsed = parseScryptHash(encoded);
  if (!parsed) return false;
  let derived: Buffer;
  try {
    derived = await scryptAsync(password, parsed.salt, parsed.hash.length, { N: parsed.N, r: parsed.r, p: parsed.p, maxmem: MAXMEM });
  } catch {
    return false;
  }
  return derived.length === parsed.hash.length && crypto.timingSafeEqual(derived, parsed.hash);
}

// ---- TOTP (RFC 6238, SHA-1, 6 digits, 30 s) --------------------------------

const B32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** Decode a base32 secret (case-insensitive, spaces and '=' ignored); null on
 *  an invalid character. */
export function base32Decode(input: string): Buffer | null {
  const clean = input.replace(/[\s=]/g, '').toUpperCase();
  if (!clean) return null;
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of clean) {
    const idx = B32_ALPHABET.indexOf(ch);
    if (idx < 0) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpSecret(): string {
  return base32Encode(crypto.randomBytes(20));
}

export const TOTP_PERIOD = 30;
export const TOTP_DIGITS = 6;

/** The 6-digit code for a time step (HMAC-SHA1 over the big-endian step). */
export function totpAt(secret: Buffer, step: number, digits = TOTP_DIGITS): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = crypto.createHmac('sha1', secret).update(counter).digest();
  const off = mac[mac.length - 1] & 0x0f;
  const bin = ((mac[off] & 0x7f) << 24) | (mac[off + 1] << 16) | (mac[off + 2] << 8) | mac[off + 3];
  return String(bin % 10 ** digits).padStart(digits, '0');
}

function safeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

/** Verify a code within ±window steps; returns the matched step, or null. */
export function verifyTotp(secretB32: string, code: string, opts: { window?: number; nowMs?: number } = {}): number | null {
  const clean = String(code ?? '').trim().replace(/\s+/g, '');
  if (!new RegExp(`^\\d{${TOTP_DIGITS}}$`).test(clean)) return null;
  const secret = base32Decode(secretB32);
  if (!secret || secret.length < 10) return null;
  const step = Math.floor((opts.nowMs ?? Date.now()) / 1000 / TOTP_PERIOD);
  const window = opts.window ?? 1;
  let matched: number | null = null;
  for (let d = -window; d <= window; d++) {
    if (safeEqualStr(totpAt(secret, step + d), clean)) matched = step + d;
  }
  return matched;
}

export function otpauthUri(o: { secret: string; issuer: string; account: string }): string {
  const label = `${encodeURIComponent(o.issuer)}:${encodeURIComponent(o.account)}`;
  const q = new URLSearchParams({ secret: o.secret, issuer: o.issuer, algorithm: 'SHA1', digits: String(TOTP_DIGITS), period: String(TOTP_PERIOD) });
  return `otpauth://totp/${label}?${q.toString()}`;
}

// ---- config validation and resolution --------------------------------------

/** Shape problems of one config file's `auth` block (config.ts prefixes the
 *  file label). Mirrors redirectShapeProblems. */
export function authShapeProblems(a: unknown): string[] {
  if (a === undefined) return [];
  if (typeof a !== 'object' || a === null || Array.isArray(a)) return ['auth must be an object'];
  const r = a as Record<string, unknown>;
  const out: string[] = [];
  // The hash may also come from the environment (NOTEFLOW_AUTH_PASSWORD_HASH):
  // only a value that is present is shape-checked here; presence is enforced
  // when the server resolves the auth settings.
  if (r.passwordHash !== undefined && (typeof r.passwordHash !== 'string' || !parseScryptHash(r.passwordHash))) {
    out.push("auth.passwordHash must be a password hash from './start.sh auth password' (scrypt$N$r$p$salt$hash)");
  }
  for (const k of ['totpSecret', 'totpIssuer', 'totpAccount'] as const) {
    if (r[k] !== undefined && (typeof r[k] !== 'string' || r[k].trim() === '')) out.push(`auth.${k} must be a non-empty string`);
  }
  if (typeof r.totpSecret === 'string' && (base32Decode(r.totpSecret)?.length ?? 0) < 10) {
    out.push('auth.totpSecret must be a base32 secret from \'./start.sh auth totp\'');
  }
  for (const [key, unit] of [['sessionHours', 'hours'], ['rememberDays', 'days'], ['windowMinutes', 'minutes']] as const) {
    if (r[key] !== undefined && (typeof r[key] !== 'number' || !Number.isFinite(r[key]) || r[key] <= 0)) {
      out.push(`auth.${key} must be a positive number of ${unit}`);
    }
  }
  if (r.maxAttempts !== undefined && (!Number.isInteger(r.maxAttempts) || (r.maxAttempts as number) < 1)) {
    out.push('auth.maxAttempts must be a positive integer');
  }

  return out;
}

export const ENV_PASSWORD_HASH = 'NOTEFLOW_AUTH_PASSWORD_HASH';
export const ENV_TOTP_SECRET = 'NOTEFLOW_AUTH_TOTP_SECRET';

/** The effective auth settings: the config block with environment overrides
 *  (NOTEFLOW_AUTH_PASSWORD_HASH / NOTEFLOW_AUTH_TOTP_SECRET), or null when no
 *  login is configured at all. Throws on a malformed value from the env. */
export function resolveAuth(cfg: { auth?: AuthConfig; siteName?: string }): ResolvedAuth | null {
  const envHash = process.env[ENV_PASSWORD_HASH];
  const envTotp = process.env[ENV_TOTP_SECRET];
  const block = cfg.auth;
  if (!block && !envHash && !envTotp) return null;
  const passwordHash = envHash || block?.passwordHash;
  if (!passwordHash) throw new BuildError(`auth: passwordHash is missing (set auth.passwordHash or ${ENV_PASSWORD_HASH})`);
  if (envHash && !parseScryptHash(envHash)) {
    throw new BuildError(`${ENV_PASSWORD_HASH} is not a password hash from './start.sh auth password'`);
  }
  if (!parseScryptHash(passwordHash)) throw new BuildError('auth.passwordHash is not a valid scrypt hash');
  const totpSecret = envTotp || block?.totpSecret || null;
  const decodedSecret = totpSecret ? base32Decode(totpSecret) : null;
  if (totpSecret && (!decodedSecret || decodedSecret.length < 10)) {
    throw new BuildError(envTotp ? `${ENV_TOTP_SECRET} is not a base32 TOTP secret` : 'auth.totpSecret is not a base32 TOTP secret');
  }
  const positive = (v: number | undefined, dflt: number): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : dflt);
  return {
    passwordHash,
    totpSecret,
    totpIssuer: block?.totpIssuer?.trim() || cfg.siteName || 'NoteFlow',
    totpAccount: block?.totpAccount?.trim() || 'admin',
    sessionHours: positive(block?.sessionHours, 12),
    rememberDays: positive(block?.rememberDays, 30),
    maxAttempts: typeof block?.maxAttempts === 'number' && block.maxAttempts >= 1 ? Math.floor(block.maxAttempts) : 5,
    windowMinutes: positive(block?.windowMinutes, 15),
  };
}
