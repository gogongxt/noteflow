// Admin-login setup: hash a password for `auth.passwordHash`, or mint a TOTP
// secret for `auth.totpSecret`. Prints config-ready values; reads the
// password from stdin when piped, or prompts on a terminal without echo.
import { generateTotpSecret, hashPassword, otpauthUri, verifyPassword } from '../core/auth.ts';
import { loadConfig, ROOT } from '../core/config.ts';
import { BuildError, argPath, fatal, parseArgs } from '../core/util.ts';
import { maybeHelp } from './help.ts';

maybeHelp('auth');
const args = parseArgs(process.argv.slice(2));
const sub = args._[0];

async function readPassword(): Promise<string> {
  const stdin = process.stdin;
  if (stdin.isTTY) {
    process.stdout.write('Password: ');
    const pw = await new Promise<string>((resolve) => {
      let buf = '';
      stdin.setRawMode?.(true);
      stdin.resume();
      stdin.setEncoding('utf8');
      const onData = (ch: string): void => {
        for (const c of ch) {
          if (c === '\r' || c === '\n') {
            stdin.setRawMode?.(false);
            stdin.pause();
            stdin.off('data', onData);
            process.stdout.write('\n');
            resolve(buf);
            return;
          }
          if (c === '\u0003') {
            process.stdout.write('\n');
            process.exit(130);
          }
          if (c === '\u007f' || c === '\b') buf = buf.slice(0, -1);
          else buf += c;
        }
      };
      stdin.on('data', onData);
    });
    return pw;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
}

async function main(): Promise<void> {
  if (sub === 'password') {
    const given = typeof args.password === 'string' ? args.password : undefined;
    const password = given ?? (await readPassword());
    if (password.length < 8) throw new BuildError('password must be at least 8 characters');
    const hash = hashPassword(password);
    // Round-trip: a hash that does not verify would lock the owner out.
    if (!(await verifyPassword(password, hash))) throw new BuildError('hash verification failed');
    console.log('# Add to site.config.local.mjs (or set NOTEFLOW_AUTH_PASSWORD_HASH in the container env):');
    console.log('auth: {');
    console.log(`  passwordHash: ${JSON.stringify(hash)},`);
    console.log(`},`);
    return;
  }
  if (sub === 'totp') {
    const configArg = typeof args.config === 'string' ? argPath('--config', args.config, ROOT) : undefined;
    let issuer = 'NoteFlow';
    let account = 'admin';
    try {
      const cfg = await loadConfig(configArg);
      issuer = cfg.auth?.totpIssuer || cfg.siteName || issuer;
      account = cfg.auth?.totpAccount || account;
    } catch {
      /* no config yet: label with the defaults */
    }
    const secret = generateTotpSecret();
    const uri = otpauthUri({ secret, issuer, account });
    console.log('# Add to site.config.local.mjs (or set NOTEFLOW_AUTH_TOTP_SECRET in the container env):');
    console.log('auth: {');
    console.log(`  totpSecret: ${JSON.stringify(secret)},`);
    console.log(`  totpIssuer: ${JSON.stringify(issuer)},`);
    console.log(`  totpAccount: ${JSON.stringify(account)},`);
    console.log('},');
    console.log('');
    console.log('# Authenticator setup (otpauth URL; paste into your app or add manually):');
    console.log(uri);
    return;
  }
  console.error('Usage: ./start.sh auth password [--password <pw>]   # print auth.passwordHash');
  console.error('       ./start.sh auth totp [--config <file>]      # mint a TOTP secret + otpauth URL');
  process.exit(1);
}

main().catch(fatal);
