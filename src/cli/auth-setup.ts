import QRCode from 'qrcode';
import { generateTotpSecret, hashPassword, otpauthUri, verifyPassword, verifyTotp } from '../core/auth.ts';
import { BuildError } from '../core/util.ts';

export interface SetupIo {
  password(prompt: string): Promise<string>;
  answer(prompt: string): Promise<string>;
  print(text: string): void;
}

export async function readPassword(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
  }
  const stdin = process.stdin;
  process.stdout.write(prompt);
  return new Promise<string>((resolve) => {
    let value = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const onData = (chunk: string): void => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          process.stdout.write('\n');
          resolve(value);
          return;
        }
        if (ch === '\u0003') {
          process.stdout.write('\n');
          process.exit(130);
        }
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

export async function setupAuth(io: SetupIo, nowMs = Date.now()): Promise<string> {
  io.print('These labels only identify the entry in your authenticator.');
  const issuer = (await io.answer('Authenticator issuer [NoteFlow]: ')) || 'NoteFlow';
  const account = (await io.answer('Authenticator account label [admin]: ')) || 'admin';
  let password = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    password = await io.password('New admin password (at least 8 characters): ');
    if (password.length < 8) {
      io.print('Password must be at least 8 characters.');
      attempt--;
      continue;
    }
    if (password !== await io.password('Repeat the password: ')) {
      io.print('Passwords do not match. Please try again.');
      continue;
    }
    const passwordHash = hashPassword(password);
    if (!(await verifyPassword(password, passwordHash))) throw new BuildError('hash verification failed');

    const totpSecret = generateTotpSecret();
    const uri = otpauthUri({ secret: totpSecret, issuer, account });
    io.print('\nScan this QR code with your authenticator app:\n');
    io.print(await QRCode.toString(uri, { type: 'terminal', small: true }));
    io.print(`Manual setup key: ${totpSecret}\nType: TOTP, SHA1, 6 digits, 30 seconds\n`);
    for (let attempt = 0; attempt < 3; attempt++) {
      const code = await io.answer('Enter the 6-digit code from your authenticator: ');
      if (verifyTotp(totpSecret, code, { nowMs }) !== null) {
        return [
          '# Verified. Put this in the serving host\'s site.config.local.mjs,',
          '# not in the notes repository:',
          'auth: {',
          `  passwordHash: ${JSON.stringify(passwordHash)},`,
          `  totpSecret: ${JSON.stringify(totpSecret)},`,
          ...(issuer !== 'NoteFlow' ? [`  totpIssuer: ${JSON.stringify(issuer)},`] : []),
          ...(account !== 'admin' ? [`  totpAccount: ${JSON.stringify(account)},`] : []),
          '},',
          '',
          '# Restart or recreate the serving container after installing it.',
        ].join('\n');
      }
      io.print('That code did not match. Check the scan and your device clock, then try again.');
    }
    throw new BuildError('authenticator enrollment was not verified; no configuration was written');
  }
  throw new BuildError('password setup did not complete; no configuration was written');
}
