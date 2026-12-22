import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { readKeychainLogin } from '@/modules/providers/list/claude/claude-keychain.js';
import { ClaudeProviderAuth } from '@/modules/providers/list/claude/claude-auth.provider.js';

/** Runs `check` with an empty home and a stand-in for claude that prints `said` and ends with `code`. */
async function withClaude(said: string, code: number, check: () => Promise<void>) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'keychain-test-'));
  const names = ['HOME', 'CLAUDE_CLI_PATH', 'CLAUDE_CONFIG_DIR', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK'];
  const kept = names.map((name) => [name, process.env[name]] as const);
  const claude = path.join(home, 'claude');
  await writeFile(claude, `#!/bin/sh\n[ "$1 $2" = "auth status" ] && echo '${said}'\nexit ${code}\n`);
  await chmod(claude, 0o755);
  names.forEach((name) => { delete process.env[name]; });
  Object.assign(process.env, { HOME: home, CLAUDE_CLI_PATH: claude });
  try {
    await check();
  } finally {
    for (const [name, value] of kept) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(home, { recursive: true, force: true });
  }
}

const LOGIN = '{"loggedIn":true,"authMethod":"claude.ai","email":"me@example.com"}';

test('a login in the Keychain counts as signed in, though there is no credentials file', async () => {
  await withClaude(LOGIN, 0, async () => {
    assert.deepEqual(await readKeychainLogin('darwin'), { email: 'me@example.com' });
    assert.equal(await readKeychainLogin('linux'), null, 'elsewhere the file is the login');
  });
});

test('no login, an API key alone and a claude that fails are not a login', async () => {
  const answers: [string, number][] = [['{"loggedIn":false,"authMethod":"none"}', 1],
    ['{"loggedIn":true,"authMethod":"api_key"}', 0], [LOGIN, 1], ['not json', 0]];
  for (const [said, code] of answers) {
    await withClaude(said, code, async () => assert.equal(await readKeychainLogin('darwin'), null, said));
  }
});

test('the settings page is told about it', { skip: process.platform !== 'darwin' }, async () => {
  await withClaude(LOGIN, 0, async () => {
    const auth = new ClaudeProviderAuth();
    auth.checkInstalled = () => ({ installed: true, exitCode: 0, version: '2.1.0' });
    const status = await auth.getStatus();
    assert.equal(status.authenticated, true);
    assert.equal(status.email, 'me@example.com');
    assert.equal(status.error, undefined);
  });
});
