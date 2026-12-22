import { execFile } from 'node:child_process';

import { resolveClaudeCodeExecutablePath } from '@/shared/claude-cli-path.js';
import { readObjectRecord, readOptionalString } from '@/shared/utils.js';

/**
 * On macOS `claude /login` keeps the login in the Keychain and writes no `.credentials.json`, so a missing file says
 * nothing there. Claude itself does know: `claude auth status` prints JSON, without any secret, and ends with 1 when
 * nobody is signed in. Null means "no login found here", and the caller then says what it always said.
 */
export function readKeychainLogin(platform: NodeJS.Platform = process.platform): Promise<{ email: string | null } | null> {
  const claude = platform === 'darwin' && resolveClaudeCodeExecutablePath(process.env.CLAUDE_CLI_PATH);
  if (!claude) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    execFile(claude, ['auth', 'status'], { timeout: 5000 }, (error, stdout) => {
      try {
        const status = error ? null : readObjectRecord(JSON.parse(stdout));
        // An API key counts as signed in too, but it is not a login, and the caller has already looked for one.
        const signedIn = status?.loggedIn === true && status.authMethod === 'claude.ai';
        resolve(signedIn ? { email: readOptionalString(status.email) ?? null } : null);
      } catch {
        resolve(null);
      }
    });
  });
}
