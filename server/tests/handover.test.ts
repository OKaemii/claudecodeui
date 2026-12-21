import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const room = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'handover-test-')));
process.env.COMMONS_STATE_DIR = path.join(room, 'commons');
process.env.DATABASE_PATH = path.join(room, 'test.db');
fs.mkdirSync(path.join(room, 'commons/ctx'), { recursive: true });
fs.mkdirSync(path.join(room, 'commons/restart'));
fs.mkdirSync(path.join(room, 'project'));

const { initializeDatabase, sessionsDb } = await import('@/modules/database/index.js');
const { connectedClients } = await import('@/modules/websocket/index.js');
const { providerRuntimeService } = await import('@/modules/providers/index.js');
const { continuedEvent, handoverEnvironment, rememberContinuation, reportContext } = await import('../handover-turns.js');
const { takeNotes } = await import('../handover.js');
await initializeDatabase();
after(() => fs.rmSync(room, { recursive: true, force: true }));

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const chat = (n: number) => sessionsDb.createAppSession(id(n), 'claude', path.join(room, 'project'), 'A chat');
const note = (n: number, extra = {}) => fs.writeFileSync(
  path.join(room, 'commons/restart', `web-${id(n)}.json`),
  JSON.stringify({ cwd: path.join(room, 'project'), prompt: `Continue from file ${n}`, relay: 0, ...extra }),
);

function runtime(holding: string[] = []) {
  const calls: { command: string; options: Record<string, unknown> }[] = [];
  const stopped: string[] = [];
  const stub = {
    ...providerRuntimeService,
    hasRuntime: () => true,
    hasBackgroundWork: (sessionId: string) => holding.includes(sessionId),
    abort: async (_provider: string, sessionId: string) => { stopped.push(sessionId); return true; },
    run: async (_provider: string, command: string, options: Record<string, unknown>) => { calls.push({ command, options }); },
  } as unknown as typeof providerRuntimeService;
  return { stub, calls, stopped };
}

test('two chats that hand over together each carry on in a chat of their own, with their own settings', async () => {
  chat(1); chat(2);
  handoverEnvironment(id(1), { model: 'opus', permissionMode: 'acceptEdits', toolsSettings: { allowedTools: ['Read'] }, images: ['x'] });
  handoverEnvironment(id(2), { model: 'sonnet', permissionMode: 'default' });
  note(1); note(2);
  const events: { kind: string; sessionId: string }[] = [];
  const page = { readyState: 1, send: (text: string) => { events.push(JSON.parse(text) as (typeof events)[number]); } };
  connectedClients.add(page as never);
  const { stub, calls, stopped } = runtime([id(1)]);
  await Promise.all([takeNotes(stub), takeNotes(stub)]);
  await takeNotes(stub);
  connectedClients.delete(page as never);

  assert.deepEqual(calls.map((call) => call.command).sort(), ['Continue from file 1', 'Continue from file 2']);
  const first = calls.find((call) => call.command.endsWith('1'))!;
  assert.deepEqual([first.options.model, first.options.permissionMode, first.options.toolsSettings], ['opus', 'acceptEdits', { allowedTools: ['Read'] }]);
  assert.equal(calls.find((call) => call.command.endsWith('2'))!.options.model, 'sonnet');
  assert.deepEqual(stopped, [id(1)], 'a process held for background work outlived its chat');
  assert.equal(continuedEvent(id(1))?.nextSessionId, first.options.sessionId);
  assert.deepEqual(events.filter((event) => event.kind === 'session_continued').map((event) => event.sessionId).sort(), [id(1), id(2)]);
});

test('a note for no chat here starts nothing and is not tried again', async () => {
  note(9);
  const { stub, calls } = runtime();
  await takeNotes(stub);
  assert.equal(calls.length, 0);
  assert.deepEqual(fs.readdirSync(path.join(room, 'commons/restart')), []);
});

test('twenty handovers in a row stop and wait for the owner', async () => {
  for (let n = 20; n < 40; n += 1) rememberContinuation(id(n), id(n + 1));
  chat(40); note(40);
  const { stub, calls } = runtime();
  await takeNotes(stub);
  assert.equal(calls.length, 0);
});

test('the hook learns how full a chat is, and never from a guessed window', () => {
  const read = (name: string) => {
    try { return JSON.parse(fs.readFileSync(path.join(room, 'commons/ctx', `${name}.json`), 'utf8')) as { pct: number }; } catch { return null; }
  };
  reportContext('first', 'opus', 120_000, null);
  assert.equal(read('first'), null, 'a window nobody stated was used');
  reportContext('second', 'opus', 120_000, 200_000);
  assert.equal(read('second')?.pct, 60);
  reportContext('third', 'opus', 50_000, null);
  assert.equal(read('third')?.pct, 25);
  reportContext('../out', 'opus', 1, 200_000);
  assert.equal(fs.existsSync(path.join(room, 'commons/out.json')), false);
});

test('only a real chat id reaches the hook as a file name', () => {
  assert.deepEqual(handoverEnvironment('../../x', {}), {});
  const environment = handoverEnvironment(id(1), { restartRelay: true });
  assert.deepEqual([environment.HS_CLAUDE_NOTE, environment.HS_CLAUDE_RELAY_RESTART], [`web-${id(1)}`, '1']);
});
