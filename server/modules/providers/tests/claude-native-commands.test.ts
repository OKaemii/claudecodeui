import assert from 'node:assert/strict';
import test from 'node:test';

import type { SlashCommand } from '@anthropic-ai/claude-agent-sdk';

import { createClaudeNativeCommandsLister } from '@/modules/providers/list/claude/claude-native-commands.provider.js';

/**
 * The composer's `/` menu offers Claude Code's own commands from this list.
 * It keeps only the rows Claude Code marks as its own and a user can use,
 * and it asks the CLI at most once an hour, however many menus open at once.
 */

const sdkCommand = (overrides: Partial<SlashCommand> & { name: string }): SlashCommand => ({
  description: '',
  argumentHint: '',
  ...overrides,
});

const PROBE_RESULT: SlashCommand[] = [
  sdkCommand({ name: 'compact', description: 'Free up context', argumentHint: '<instructions>', builtin: true }),
  sdkCommand({ name: 'usage', description: 'Show usage', aliases: ['cost', 'stats'], builtin: true }),
  sdkCommand({ name: 'my-skill', description: 'A user skill' }),
  sdkCommand({ name: '__remote-workflow', description: 'Internal', builtin: true }),
  sdkCommand({ name: 'agents', description: '(removed) Ask Claude instead', builtin: true }),
];

test('keeps only usable built-in commands, in the shape the menu reads', async () => {
  const list = createClaudeNativeCommandsLister(async () => PROBE_RESULT);

  assert.deepEqual(await list(), [
    { name: 'compact', description: 'Free up context', argumentHint: '<instructions>', aliases: [] },
    { name: 'usage', description: 'Show usage', argumentHint: '', aliases: ['cost', 'stats'] },
  ]);
});

test('concurrent callers share one probe and later ones read the cache until it expires', async () => {
  let probes = 0;
  let clock = 0;
  const list = createClaudeNativeCommandsLister(async () => {
    probes += 1;
    return PROBE_RESULT;
  }, () => clock);

  await Promise.all([list(), list(), list()]);
  assert.equal(probes, 1);

  clock += 59 * 60 * 1000;
  await list();
  assert.equal(probes, 1);

  clock += 2 * 60 * 1000;
  await list();
  assert.equal(probes, 2);
});

test('a failed probe is not cached', async () => {
  let probes = 0;
  const list = createClaudeNativeCommandsLister(async () => {
    probes += 1;
    if (probes === 1) {
      throw new Error('CLI did not start');
    }
    return PROBE_RESULT;
  });

  await assert.rejects(list(), /CLI did not start/);
  assert.equal((await list()).length, 2);
  assert.equal(probes, 2);
});
