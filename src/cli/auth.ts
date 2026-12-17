import QRCode from 'qrcode';
import { generateTotpSecret, hashPassword, otpauthUri, verifyPassword } from '../core/auth.ts';
import { BuildError, fatal, parseArgs } from '../core/util.ts';
import { readPassword, setupAuth } from './auth-setup.ts';
import { maybeHelp } from './help.ts';

maybeHelp('auth');
const args = parseArgs(process.argv.slice(2));
const sub = args._[0];

async function main(): Promise<void> {
  if (sub === 'setup') {
    if (!process.stdin.isTTY) throw new BuildError('auth setup needs an interactive terminal');
    console.log(await setupAuth({ password: readPassword, answer: readPassword, print: console.log }));
    return;
  }
  if (sub === 'password') {
    const password = typeof args.password === 'string' ? args.password : await readPassword('Password: ');
    if (password.length < 8) throw new BuildError('password must be at least 8 characters');
    const passwordHash = hashPassword(password);
    if (!(await verifyPassword(password, passwordHash))) throw new BuildError('hash verification failed');
    console.log(`# Environment overrides notes/site.config.local.mjs; auth.passwordHash is the fallback:\nNOTEFLOW_AUTH_PASSWORD_HASH='${passwordHash}'`);
    return;
  }
  if (sub === 'totp') {
    const secret = generateTotpSecret();
    const uri = otpauthUri({ secret, issuer: 'NoteFlow', account: 'admin' });
    console.log('# Scan with your authenticator app:');
    console.log(await QRCode.toString(uri, { type: 'terminal', small: true }));
    console.log(`# Environment overrides notes/site.config.local.mjs; auth.totpSecret is the fallback:\nNOTEFLOW_AUTH_TOTP_SECRET=${JSON.stringify(secret)}\n\n# Manual import:\n${uri}`);
    return;
  }
  throw new BuildError('usage: ./start.sh auth setup | auth password [--password <pw>] | auth totp');
}

main().catch(fatal);
