import assert from 'node:assert/strict';
import test from 'node:test';

import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';

/**
 * Claude Code adds some user-role rows itself. The terminal CLI shows them as
 * labelled notices, never as the user's prompt, so the web UI must not draw
 * them as the user's bubble. The row shapes below are copied from Claude Code
 * 2.1.332 output: the live `stream-json` line and the stored transcript rows.
 */
const SESSION_ID = '00000000-0000-4000-8000-000000000000';
const provider = () => new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });

test('live Stop hook feedback is a notice, not the user\'s message', () => {
  const row = {
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text: 'Stop hook feedback:\nExample feedback from a hook' }] },
    parent_tool_use_id: null,
    uuid: '11111111-1111-4111-8111-111111111111',
    timestamp: '2026-01-01T00:00:00.000Z',
    isSynthetic: true,
  };

  const messages = provider().normalizeMessage(row, SESSION_ID);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].kind, 'notice');
  assert.equal(messages[0].role, undefined);
  assert.equal(messages[0].summary, 'Stop hook feedback');
  assert.equal(messages[0].content, 'Example feedback from a hook');
});

test('stored Stop hook feedback shows as the same notice after a reload', () => {
  const row = {
    type: 'user',
    isMeta: true,
    rowSource: 'hook',
    hookText: true,
    uuid: '22222222-2222-4222-8222-222222222222',
    timestamp: '2026-01-01T00:00:00.000Z',
    message: { role: 'user', content: 'Stop hook feedback:\nThe hook asked for a change.' },
  };

  const messages = provider().normalizeMessage(row, SESSION_ID);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].kind, 'notice');
  assert.equal(messages[0].content, 'The hook asked for a change.');
});

test('a subagent hand-back delivered mid-turn is a notice with the report', () => {
  const row = {
    type: 'attachment',
    uuid: '33333333-3333-4333-8333-333333333333',
    timestamp: '2026-01-01T00:00:00.000Z',
    attachment: {
      type: 'queued_command',
      prompt: '<agent-message from="a0000000000000001">\n[Subagent hand-back] The report follows:\n  Findings…\n</agent-message>',
      source_uuid: '44444444-4444-4444-8444-444444444444',
      commandMode: 'prompt',
      isMeta: true,
      origin: {
        kind: 'peer',
        from: 'a0000000000000001',
        name: 'web-fetch',
        body: '[Subagent hand-back] The report follows:\n  Findings…',
        handback: true,
        handbackReportText: 'Findings…',
      },
    },
  };

  const messages = provider().normalizeMessage(row, SESSION_ID);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].kind, 'notice');
  assert.equal(messages[0].summary, 'Message from @web-fetch');
  assert.equal(messages[0].content, 'Findings…');
});

test('a stored peer message row is a notice too', () => {
  const row = {
    type: 'user',
    isMeta: true,
    uuid: 'a1b2c3d4-0000-4000-8000-000000000001',
    timestamp: '2026-01-01T00:00:00.000Z',
    origin: { kind: 'peer', from: 'a0000000000000002' },
    message: { role: 'user', content: 'Another Claude session sent a message:\n<agent-message from="a0000000000000002">hi</agent-message>' },
  };

  const messages = provider().normalizeMessage(row, SESSION_ID);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].kind, 'notice');
  assert.equal(messages[0].summary, 'Message from @a0000000000000002');
});

test('the user\'s own messages and steered prompts are unchanged', () => {
  const typed = {
    type: 'user',
    uuid: 'b1b2c3d4-0000-4000-8000-000000000002',
    timestamp: '2026-01-01T00:00:00.000Z',
    origin: { kind: 'human' },
    message: { role: 'user', content: 'Stop hook feedback: is what I want to ask about' },
  };
  const typedMessages = provider().normalizeMessage(typed, SESSION_ID);
  assert.equal(typedMessages.length, 1);
  assert.equal(typedMessages[0].kind, 'text');
  assert.equal(typedMessages[0].role, 'user');

  const steered = {
    type: 'attachment',
    uuid: '55555555-5555-4555-8555-555555555555',
    timestamp: '2026-01-01T00:00:00.000Z',
    attachment: { type: 'queued_command', prompt: 'skip the rest', source_uuid: 'steer-1', commandMode: 'prompt', origin: { kind: 'human' } },
  };
  const steeredMessages = provider().normalizeMessage(steered, SESSION_ID);
  assert.equal(steeredMessages.length, 1);
  assert.equal(steeredMessages[0].kind, 'text');
  assert.equal(steeredMessages[0].role, 'user');
});

test('Claude Code\'s "No response requested." filler is not drawn as a reply', () => {
  // Stored row shape from a Claude Code 2.1.332 transcript, written when a
  // conversation whose last turn died mid-tool-call was resumed.
  const filler = {
    type: 'assistant',
    uuid: 'e1b2c3d4-0000-4000-8000-000000000004',
    timestamp: '2026-01-01T00:00:00.000Z',
    isApiErrorMessage: false,
    message: {
      id: 'e1b2c3d4-0000-4000-8000-000000000005',
      role: 'assistant',
      model: '<synthetic>',
      type: 'message',
      content: [{ type: 'text', text: 'No response requested.' }],
    },
  };
  assert.deepEqual(provider().normalizeMessage(filler, SESSION_ID), []);
});

test('a real reply or an API error with that text is still shown', () => {
  const realReply = {
    type: 'assistant',
    uuid: 'f1b2c3d4-0000-4000-8000-000000000006',
    timestamp: '2026-01-01T00:00:00.000Z',
    message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'No response requested.' }] },
  };
  const realMessages = provider().normalizeMessage(realReply, SESSION_ID);
  assert.equal(realMessages.length, 1);
  assert.equal(realMessages[0].content, 'No response requested.');

  const apiError = {
    type: 'assistant',
    uuid: 'f1b2c3d4-0000-4000-8000-000000000007',
    timestamp: '2026-01-01T00:00:00.000Z',
    isApiErrorMessage: true,
    message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }] },
  };
  assert.equal(provider().normalizeMessage(apiError, SESSION_ID).length, 1);
});

test('other CLI-added rows keep their old handling', () => {
  const autoContinuation = {
    type: 'user',
    isMeta: true,
    uuid: 'd1b2c3d4-0000-4000-8000-000000000003',
    timestamp: '2026-01-01T00:00:00.000Z',
    origin: { kind: 'auto-continuation' },
    message: { role: 'user', content: 'Your claude.ai usage limit has reset. Continue the task.' },
  };
  assert.deepEqual(provider().normalizeMessage(autoContinuation, SESSION_ID), []);
});
