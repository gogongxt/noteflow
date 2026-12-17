import { test } from 'node:test';
import assert from 'node:assert/strict';
import { base32Decode, parseScryptHash, totpAt, verifyPassword } from '../src/core/auth.ts';
import { setupAuth, type SetupIo } from '../src/cli/auth-setup.ts';

const NOW = 1_700_000_000_000;

function envOf(block: string): Record<string, string> {
  return Object.fromEntries([...block.matchAll(/^(NOTEFLOW_\w+)=(.*)$/gm)].map((m) => [m[1], m[2].replace(/^(['"])(.*)\1$/, '$2')]));
}

test('auth setup: confirms the password, renders a QR, and verifies enrollment before printing config', async () => {
  const passwords = ['short', 'short', 'correct horse battery', 'not the same', 'correct horse battery', 'correct horse battery'];
  const answers = ['', ''];
  let printed = '';
  let codeChecked = false;
  const io: SetupIo = {
    password: async () => passwords.shift()!,
    answer: async () => {
      if (answers.length) return answers.shift()!;
      // Read the QR's own enrollment secret, as an authenticator would.
      const secret = printed.match(/Manual setup key: ([A-Z2-7]{32})/)?.[1];
      assert.ok(secret);
      assert.match(printed, /\u001b\[47m/, 'the terminal QR carries the scanner-friendly white background');
      assert.ok(printed.includes('otpauth') === false, 'no need to expose the URL when a QR and manual key are present');
      codeChecked = true;
      return totpAt(base32Decode(secret)!, Math.floor(NOW / 30000));
    },
    print: (text) => { printed += text + '\n'; },
  };
  const block = await setupAuth(io, NOW);
  assert.equal(codeChecked, true);
  assert.equal(passwords.length, 0, 'a short password and a mismatched confirmation are retried');
  assert.equal(answers.length, 0);
  assert.match(printed, /Password must be at least 8/);
  assert.match(printed, /Passwords do not match/);
  assert.doesNotMatch(printed, /correct horse battery/, 'the password is never echoed');
  const env = envOf(block);
  assert.deepEqual(Object.keys(env).sort(), ['NOTEFLOW_AUTH_PASSWORD_HASH', 'NOTEFLOW_AUTH_TOTP_SECRET']);
  assert.ok(parseScryptHash(env.NOTEFLOW_AUTH_PASSWORD_HASH));
  assert.equal(await verifyPassword('correct horse battery', env.NOTEFLOW_AUTH_PASSWORD_HASH), true);
  assert.match(env.NOTEFLOW_AUTH_TOTP_SECRET, /^[A-Z2-7]{32}$/);
  assert.match(block, /Verified[\s\S]*Restart or recreate/);
});

test('auth setup: an invalid code produces no configuration; a fresh code can be verified', async () => {
  let printed = '';
  let promptCount = 0;
  await assert.rejects(setupAuth({
    password: async () => 'correct horse battery',
    answer: async () => ++promptCount <= 2 ? '' : '000000',
    print: (text) => { printed += text + '\n'; },
  }, NOW), /enrollment was not verified/);
  assert.equal((printed.match(/That code did not match/g) ?? []).length, 3);
  assert.doesNotMatch(printed, /NOTEFLOW_AUTH_PASSWORD_HASH/, 'failure never prints an installable partial config');

  printed = '';
  promptCount = 0;
  let correctAnswer = false;
  const result = await setupAuth({
    password: async () => 'correct horse battery',
    answer: async () => {
      if (++promptCount === 1) return 'Private notes';
      if (promptCount === 2) return 'owner';
      correctAnswer = true;
      return totpAt(base32Decode(printed.match(/Manual setup key: ([A-Z2-7]{32})/)![1])!, Math.floor(NOW / 30000));
    },
    print: (text) => { printed += text + '\n'; },
  }, NOW);
  assert.equal(correctAnswer, true);
  const env = envOf(result);
  assert.ok(parseScryptHash(env.NOTEFLOW_AUTH_PASSWORD_HASH));
  assert.match(env.NOTEFLOW_AUTH_TOTP_SECRET, /^[A-Z2-7]{32}$/);
});
