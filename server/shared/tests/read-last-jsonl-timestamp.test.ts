import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { readLastJsonlTimestamp } from '@/shared/utils.js';

function writeJsonl(lines: string[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'last-timestamp-'));
  const file = path.join(dir, 'session.jsonl');
  fs.writeFileSync(file, lines.join('\n') + '\n');
  return file;
}

test('readLastJsonlTimestamp skips trailing lines that have no timestamp', async () => {
  const file = writeJsonl([
    JSON.stringify({ type: 'user', timestamp: '2026-01-01T10:00:00.000Z' }),
    JSON.stringify({ type: 'assistant', timestamp: '2026-01-02T11:30:00.000Z' }),
    JSON.stringify({ type: 'cost-state', sessionId: 'abc', totalCostUSD: 1 }),
    JSON.stringify({ type: 'tools-used', tools: ['Read'] }),
  ]);
  assert.equal(await readLastJsonlTimestamp(file), '2026-01-02T11:30:00.000Z');
});

test('readLastJsonlTimestamp finds a timestamp behind more than one read chunk, across split characters', async () => {
  const filler = JSON.stringify({ type: 'cost-state', note: 'é€😀'.repeat(20_000) });
  const file = writeJsonl([
    JSON.stringify({ type: 'user', timestamp: '2026-03-04T05:06:07.000Z', text: 'é€😀'.repeat(30_000) }),
    filler,
  ]);
  assert.ok(fs.statSync(file).size > 3 * 64 * 1024);
  assert.equal(await readLastJsonlTimestamp(file), '2026-03-04T05:06:07.000Z');
});

test('readLastJsonlTimestamp skips timestamped lines the filter rejects', async () => {
  const file = writeJsonl([
    JSON.stringify({ timestamp: '2026-04-19T15:08:10.945Z', type: 'response_item', payload: { type: 'message' } }),
    JSON.stringify({ timestamp: '2026-11-18T10:39:40.154Z', type: 'event_msg', payload: { type: 'thread_settings_applied' } }),
  ]);
  const isMessage = (entry: Record<string, unknown>) =>
    entry.type === 'response_item' && (entry.payload as { type?: unknown }).type === 'message';
  assert.equal(await readLastJsonlTimestamp(file, isMessage), '2026-04-19T15:08:10.945Z');
});

test('readLastJsonlTimestamp returns undefined when no line has a timestamp or the file is missing', async () => {
  const file = writeJsonl([JSON.stringify({ type: 'cost-state' }), 'not json']);
  assert.equal(await readLastJsonlTimestamp(file), undefined);
  assert.equal(await readLastJsonlTimestamp(path.join(os.tmpdir(), 'no-such-dir', 'x.jsonl')), undefined);
});
