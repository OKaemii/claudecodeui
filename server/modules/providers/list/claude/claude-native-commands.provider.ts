import os from 'node:os';

import { query, type SDKUserMessage, type SlashCommand } from '@anthropic-ai/claude-agent-sdk';

import { resolveClaudeCodeExecutablePath } from '@/shared/claude-cli-path.js';
import type { ProviderNativeCommand } from '@/shared/types.js';

/**
 * Lists Claude Code's own slash commands (`/compact`, `/context`, …) so the
 * composer's `/` menu can offer them. CloudCLI never runs these itself: a
 * message that starts with one goes to the CLI unchanged and the CLI acts on
 * it, which is how `/compact` already worked before the menu knew about it.
 */

// The longest a probe may take. One usually takes a few seconds on slower hardware.
const PROBE_TIMEOUT_MS = 30_000;

// The list only changes when Claude Code is updated, so one probe an hour is
// plenty, and every menu opening after the first is answered at once.
const CACHE_TTL_MS = 60 * 60 * 1000;

type ClaudeCommandProbe = () => Promise<SlashCommand[]>;

/**
 * Starts a Claude Code process with an open prompt stream that never sends a
 * message, asks it for its command list, then closes it. No turn runs and no
 * session is saved. Settings files and MCP servers are left out so the
 * user's hooks (SessionStart and the like) and servers are not started for
 * what is only a lookup; Claude Code's own commands do not depend on them.
 */
async function probeClaudeCommands(): Promise<SlashCommand[]> {
  const abortController = new AbortController();
  let releasePrompt: () => void = () => {};
  const promptHeld = new Promise<void>((resolve) => { releasePrompt = resolve; });
  // Ends, with no message sent, once the probe releases it.
  const prompt: AsyncIterable<SDKUserMessage> = {
    [Symbol.asyncIterator]: () => ({
      next: async (): Promise<IteratorResult<SDKUserMessage>> => {
        await promptHeld;
        return { done: true, value: undefined };
      },
    }),
  };

  const probeQuery = query({
    prompt,
    options: {
      cwd: os.homedir(),
      persistSession: false,
      settingSources: [],
      strictMcpConfig: true,
      abortController,
      pathToClaudeCodeExecutable: resolveClaudeCodeExecutablePath(process.env.CLAUDE_CLI_PATH),
    },
  });

  const timer = setTimeout(() => abortController.abort(), PROBE_TIMEOUT_MS);
  try {
    return await probeQuery.supportedCommands();
  } finally {
    clearTimeout(timer);
    releasePrompt();
    probeQuery.close();
  }
}

/**
 * Keeps the commands Claude Code marks as its own (skills and custom
 * commands reach the menu by other routes), minus the ones it reports but
 * that a user cannot use: `__`-prefixed internals and ones described as
 * removed.
 */
function toNativeCommands(commands: SlashCommand[]): ProviderNativeCommand[] {
  return commands
    .filter((command) => command.builtin === true)
    .filter((command) => !command.name.startsWith('__'))
    .filter((command) => !(command.description ?? '').trimStart().startsWith('(removed)'))
    .map((command) => ({
      name: command.name,
      description: command.description ?? '',
      argumentHint: command.argumentHint ?? '',
      aliases: command.aliases ?? [],
    }));
}

/**
 * Builds a cached lister around a probe. Concurrent callers share one probe;
 * a failed probe is not cached, so the next call tries again.
 *
 * Used by this file for the live lister and by the providers module's tests
 * to drive the cache with a scripted probe and clock.
 */
export function createClaudeNativeCommandsLister(
  probe: ClaudeCommandProbe = probeClaudeCommands,
  now: () => number = Date.now,
): () => Promise<ProviderNativeCommand[]> {
  let cached: { commands: ProviderNativeCommand[]; at: number } | null = null;
  let inFlight: Promise<ProviderNativeCommand[]> | null = null;

  return async () => {
    if (cached && now() - cached.at < CACHE_TTL_MS) {
      return cached.commands;
    }
    if (!inFlight) {
      inFlight = probe()
        .then((commands) => {
          const nativeCommands = toNativeCommands(commands);
          cached = { commands: nativeCommands, at: now() };
          return nativeCommands;
        })
        .finally(() => {
          inFlight = null;
        });
    }
    return inFlight;
  };
}

/**
 * Used by the providers module's native-commands service to answer
 * `GET /api/providers/claude/native-commands`.
 */
export const listClaudeNativeCommands = createClaudeNativeCommandsLister();
