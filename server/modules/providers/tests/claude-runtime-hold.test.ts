import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import {
  listClaudeSDKBackgroundWork,
  queryClaudeSDK,
  stopClaudeSDKTask,
} from '@/modules/providers/list/claude/claude-runtime.provider.js';
import type { AnyRecord, NormalizedMessage, ProviderRuntimeContext } from '@/shared/types.js';

/**
 * The runtime keeps the CLI's stdin open after a turn's `result` while the
 * turn's background work is outstanding, and lets go when that work has
 * reported. These drive `queryClaudeSDK` with a scripted SDK stream — the
 * seam is `context.createQuery` — and watch the held prompt stream: the CLI
 * exits when it ends, so "released" is the whole outcome.
 */

const SESSION_ID = 'app-hold-session';
const NATIVE_ID = 'native-hold-session';

type Scripted = {
  emit: (message: Record<string, unknown>) => void;
  end: () => void;
  released: () => boolean;
  stopped: string[];
  /** When set, stop_task is recorded but never answered. */
  stopHangs: boolean;
  /** Every message the runtime wrote to the CLI's stdin, in order. */
  stdin: AnyRecord[];
  /** Models set on the live process with `setModel`, in order. */
  modelsSet: Array<string | undefined>;
  /** Whether `createQuery` was ever called for this CLI. */
  started: () => boolean;
};

/** A stand-in for the SDK query: yields what the test emits, and reads the held prompt to notice its release. */
function createScriptedQuery(): { createQuery: NonNullable<ProviderRuntimeContext['createQuery']>; script: Scripted } {
  const queue: Array<Record<string, unknown> | null> = [];
  let wake: (() => void) | null = null;
  let released = false;
  let started = false;
  const stopped: string[] = [];
  const stdin: AnyRecord[] = [];
  const modelsSet: Array<string | undefined> = [];

  const script: Scripted = {
    emit: (message) => { queue.push(message); wake?.(); },
    end: () => { queue.push(null); wake?.(); },
    released: () => released,
    stopped,
    stopHangs: false,
    stdin,
    modelsSet,
    started: () => started,
  };

  const createQuery: NonNullable<ProviderRuntimeContext['createQuery']> = ({ prompt }) => {
    started = true;
    void (async () => {
      for await (const message of prompt) {
        stdin.push(message as AnyRecord);
      }
      released = true;
    })();

    const iterator = (async function* () {
      for (;;) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => { wake = resolve; });
          wake = null;
          continue;
        }
        const next = queue.shift();
        if (next === null || next === undefined) {
          return;
        }
        yield next;
      }
    })();

    return Object.assign(iterator, {
      interrupt: async () => {},
      stopTask: async (taskId: string) => {
        stopped.push(taskId);
        if (script.stopHangs) await new Promise(() => {});
      },
      setModel: async (model?: string) => { modelsSet.push(model); },
    });
  };

  return { createQuery, script };
}

async function withRun(
  runTest: (context: { script: Scripted; sent: NormalizedMessage[]; done: Promise<unknown> }) => Promise<void>,
): Promise<void> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-runtime-hold-'));
  const { createQuery, script } = createScriptedQuery();
  const sent: NormalizedMessage[] = [];
  const writer = { send: (message: NormalizedMessage) => { sent.push(message); }, userId: null };
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
    createQuery,
  };

  try {
    const done = queryClaudeSDK('hello', { sessionId: SESSION_ID, cwd }, writer as never, context);
    await runTest({ script, sent, done });
    script.end();
    await done;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

const settle = () => new Promise((resolve) => { setTimeout(resolve, 25); });

// A fixed settle can be too short on a loaded machine; the supersede tests
// wait for the run to have actually processed its turn instead.
async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !condition(); attempt += 1) {
    await settle();
  }
  assert.ok(condition(), 'condition never became true');
}

const init = () => ({ type: 'system', subtype: 'init', session_id: NATIVE_ID });
const toolUse = (id: string, name: string, input: Record<string, unknown>) => ({
  type: 'assistant', session_id: NATIVE_ID, parent_tool_use_id: null,
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
});
const ack = (id: string, text: string, toolUseResult: Record<string, unknown>) => ({
  type: 'user', session_id: NATIVE_ID, parent_tool_use_id: null,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] },
  tool_use_result: toolUseResult,
});
const taskStarted = (taskId: string, toolUseId: string, taskType: string) => ({
  type: 'system', subtype: 'task_started', session_id: NATIVE_ID, task_id: taskId, tool_use_id: toolUseId, description: `Task ${taskId}`, task_type: taskType,
});
const taskNotification = (taskId: string, toolUseId: string, status: string) => ({
  type: 'system', subtype: 'task_notification', session_id: NATIVE_ID, task_id: taskId, tool_use_id: toolUseId, status, summary: `Task ${taskId} ${status}`, output_file: '',
});
const result = () => ({ type: 'result', subtype: 'success', session_id: NATIVE_ID, result: 'launched', duration_ms: 1, num_turns: 1 });

test('stopping the last outstanding task releases the held process', async () => {
  await withRun(async ({ script, sent, done }) => {
    script.emit(init());
    script.emit(toolUse('toolu_wf', 'Workflow', { script: 'export const meta = {}' }));
    script.emit(taskStarted('wf1', 'toolu_wf', 'local_workflow'));
    script.emit(ack('toolu_wf', 'Workflow launched in background. Task ID: wf1', { status: 'async_launched', taskId: 'wf1', taskType: 'local_workflow' }));
    script.emit(result());
    await waitFor(() => sent.some((message) => message.kind === 'complete') && listClaudeSDKBackgroundWork().length === 1);

    // The turn is over for the client, the process is held for the workflow.
    assert.ok(sent.some((message) => message.kind === 'complete'));
    assert.deepEqual(listClaudeSDKBackgroundWork().map((entry) => [entry.sessionId, entry.tasks.map((task) => task.taskId)]), [[SESSION_ID, ['wf1']]]);
    assert.equal(script.released(), false, 'stdin stays open while the workflow runs');

    // The user stops it. The CLI answers with a `stopped` notification and
    // pushes no follow-up turn, so nothing else would ever end the hold.
    const stopping = stopClaudeSDKTask(SESSION_ID, 'wf1');
    // A second ✕ joins the stop under way rather than sending another.
    const again = stopClaudeSDKTask(SESSION_ID, 'wf1');
    await waitFor(() => script.stopped.length > 0);
    assert.deepEqual(script.stopped, ['wf1']);
    script.emit(taskNotification('wf1', 'toolu_wf', 'stopped'));
    assert.equal(await stopping, true, 'the stop counts once the task has settled');
    assert.equal(await again, true);
    await settle();

    assert.deepEqual(listClaudeSDKBackgroundWork(), []);
    assert.equal(script.released(), true, 'the process is let go once nothing is outstanding');
    void done;
  });
});

test('a stop the CLI acknowledges without ending the task fails', async () => {
  await withRun(async ({ script, done }) => {
    script.emit(init());
    script.emit(toolUse('toolu_mon', 'Monitor', { command: 'tail -f log', description: 'watch' }));
    script.emit(taskStarted('m1', 'toolu_mon', 'local_bash'));
    script.emit(result());
    await waitFor(() => listClaudeSDKBackgroundWork().length === 1);

    await assert.rejects(stopClaudeSDKTask(SESSION_ID, 'm1', 50), /still running/);
    assert.deepEqual(script.stopped, ['m1']);
    assert.equal(listClaudeSDKBackgroundWork().length, 1, 'the task is still tracked');

    // The failed stop is not reused: another ✕ reaches the CLI again.
    await assert.rejects(stopClaudeSDKTask(SESSION_ID, 'm1', 50), /still running/);
    assert.deepEqual(script.stopped, ['m1', 'm1']);

    script.emit(taskNotification('m1', 'toolu_mon', 'stopped'));
    await settle();
    void done;
  });
});

test('a stop the CLI never answers fails at the deadline', async () => {
  await withRun(async ({ script, done }) => {
    script.emit(init());
    script.emit(toolUse('toolu_mon', 'Monitor', { command: 'tail -f log', description: 'watch' }));
    script.emit(taskStarted('m1', 'toolu_mon', 'local_bash'));
    script.emit(result());
    await waitFor(() => listClaudeSDKBackgroundWork().length === 1);

    script.stopHangs = true;
    try {
      await assert.rejects(stopClaudeSDKTask(SESSION_ID, 'm1', 50), /did not answer/);

      // The task ending still counts, answer or not.
      const stopping = stopClaudeSDKTask(SESSION_ID, 'm1');
      await waitFor(() => script.stopped.length === 2);
      script.emit(taskNotification('m1', 'toolu_mon', 'stopped'));
      assert.equal(await stopping, true);
    } finally {
      script.stopHangs = false;
    }
    await settle();
    void done;
  });
});

test('a task that reported completed keeps the hold for the turn that relays its result', async () => {
  await withRun(async ({ script }) => {
    script.emit(init());
    script.emit(toolUse('toolu_wf', 'Workflow', { script: 'export const meta = {}' }));
    script.emit(taskStarted('wf1', 'toolu_wf', 'local_workflow'));
    script.emit(ack('toolu_wf', 'Workflow launched in background. Task ID: wf1', { status: 'async_launched', taskId: 'wf1', taskType: 'local_workflow' }));
    script.emit(result());
    await settle();

    // Completed, unlike stopped, is followed by a turn the CLI pushes to relay
    // the result; closing stdin at the notification would cut it short.
    script.emit(taskNotification('wf1', 'toolu_wf', 'completed'));
    await settle();
    assert.equal(script.released(), false);

    script.emit(result());
    await settle();
    assert.equal(script.released(), true, 'the follow-up turn\'s result ends the hold');
  });
});

test('an agent that ran in the foreground and settled before the result does not hold the process', async () => {
  await withRun(async ({ script }) => {
    // An Agent call without `run_in_background` is scored as background by
    // the static rule, but the CLI ran it in the foreground: its task started
    // and settled before the turn ended. The task events know that.
    script.emit(init());
    script.emit(toolUse('toolu_agent', 'Agent', { prompt: 'Return the word FOUR', subagent_type: 'general-purpose' }));
    script.emit(taskStarted('a1', 'toolu_agent', 'local_agent'));
    script.emit(taskNotification('a1', 'toolu_agent', 'completed'));
    script.emit(ack('toolu_agent', 'FOUR', { status: 'completed', agentId: 'a1' }));
    script.emit(result());
    await waitFor(() => script.released());

    assert.deepEqual(listClaudeSDKBackgroundWork(), []);
  });
});

test('a new turn the held process cannot take stops its tasks before letting it go', async () => {
  // Two runs on one session, each with its own scripted CLI: the first is
  // held for a background agent, the second is the user's next message, run
  // in another folder — which a process cannot change, so it takes a new one.
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-runtime-hold-'));
  const otherCwd = await mkdtemp(path.join(os.tmpdir(), 'claude-runtime-hold-other-'));
  const first = createScriptedQuery();
  const second = createScriptedQuery();
  const sent: NormalizedMessage[] = [];
  const writer = { send: (message: NormalizedMessage) => { sent.push(message); }, userId: null };
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const context: Omit<ProviderRuntimeContext, 'createQuery'> = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
  };

  try {
    const firstRun = queryClaudeSDK('start an agent', { sessionId: SESSION_ID, cwd }, writer as never, { ...context, createQuery: first.createQuery });
    await settle();
    first.script.emit(init());
    first.script.emit(toolUse('toolu_agent', 'Agent', { prompt: 'sleep 90', subagent_type: 'general-purpose', run_in_background: true }));
    first.script.emit(taskStarted('a1', 'toolu_agent', 'local_agent'));
    first.script.emit(ack('toolu_agent', 'Async agent launched successfully.', { status: 'async_launched', agentId: 'a1' }));
    first.script.emit(result());
    await waitFor(() => sent.some((message) => message.kind === 'complete'));
    assert.equal(first.script.released(), false, 'the first process is held for its agent');

    // Closing stdin alone would leave the CLI waiting for the agent, so the
    // superseded process would live on next to the new one for as long as
    // the agent runs. The stop has to reach it before stdin ends, because the
    // SDK drops control requests written to an ended stdin.
    const secondRun = queryClaudeSDK('Continue', { sessionId: SESSION_ID, cwd: otherCwd }, writer as never, { ...context, createQuery: second.createQuery });
    await waitFor(() => first.script.released());
    assert.deepEqual(first.script.stopped, ['a1'], 'the held process is told to stop its agent');
    assert.equal(first.script.released(), true, 'and is then let go');
    assert.deepEqual(second.script.stopped, [], 'the new process is untouched');

    first.script.emit(taskNotification('a1', 'toolu_agent', 'stopped'));
    first.script.end();
    await firstRun;
    second.script.emit(init());
    second.script.emit(result());
    second.script.end();
    await secondRun;
    assert.deepEqual(listClaudeSDKBackgroundWork(), []);
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(otherCwd, { recursive: true, force: true });
  }
});

test('a held process is still let go when stopping its tasks throws', async () => {
  // Stopping is best effort; a stop that throws on the spot must not keep the
  // held process alive or take the new turn down with it. The new turn runs in
  // another folder, so the held process cannot take it.
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-runtime-hold-'));
  const otherCwd = await mkdtemp(path.join(os.tmpdir(), 'claude-runtime-hold-other-'));
  const first = createScriptedQuery();
  const second = createScriptedQuery();
  const sent: NormalizedMessage[] = [];
  const writer = { send: (message: NormalizedMessage) => { sent.push(message); }, userId: null };
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const context: Omit<ProviderRuntimeContext, 'createQuery'> = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
  };
  const throwingStop: NonNullable<ProviderRuntimeContext['createQuery']> = (options) =>
    Object.assign(first.createQuery(options), {
      stopTask: () => { throw new Error('stop failed'); },
    });

  try {
    const firstRun = queryClaudeSDK('start an agent', { sessionId: SESSION_ID, cwd }, writer as never, { ...context, createQuery: throwingStop });
    await settle();
    first.script.emit(init());
    first.script.emit(toolUse('toolu_agent', 'Agent', { prompt: 'sleep 90', subagent_type: 'general-purpose', run_in_background: true }));
    first.script.emit(taskStarted('a1', 'toolu_agent', 'local_agent'));
    first.script.emit(ack('toolu_agent', 'Async agent launched successfully.', { status: 'async_launched', agentId: 'a1' }));
    first.script.emit(result());
    await waitFor(() => sent.some((message) => message.kind === 'complete'));
    assert.equal(first.script.released(), false, 'the first process is held for its agent');

    const secondRun = queryClaudeSDK('Continue', { sessionId: SESSION_ID, cwd: otherCwd }, writer as never, { ...context, createQuery: second.createQuery });
    await waitFor(() => first.script.released());
    assert.equal(first.script.released(), true, 'the held process is let go anyway');

    first.script.end();
    await firstRun;
    second.script.emit(init());
    second.script.emit(result());
    second.script.end();
    await secondRun;
    assert.equal(second.script.released(), true, 'the new turn ran to completion');
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(otherCwd, { recursive: true, force: true });
  }
});

/**
 * Starts a run held open for a background agent, as the first half of the
 * tests below: a first chat run whose turn is over while its agent runs.
 */
async function startHeldRun(cwd: string) {
  const first = createScriptedQuery();
  const second = createScriptedQuery();
  const firstSent: NormalizedMessage[] = [];
  const secondSent: NormalizedMessage[] = [];
  const firstWriter = { send: (message: NormalizedMessage) => { firstSent.push(message); }, userId: null };
  const secondWriter = { send: (message: NormalizedMessage) => { secondSent.push(message); }, userId: null };
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const context: Omit<ProviderRuntimeContext, 'createQuery'> = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
  };

  const firstRun = queryClaudeSDK('start an agent', { sessionId: SESSION_ID, cwd }, firstWriter as never, { ...context, createQuery: first.createQuery });
  await settle();
  first.script.emit(init());
  first.script.emit(toolUse('toolu_agent', 'Agent', { prompt: 'sleep 90', subagent_type: 'general-purpose', run_in_background: true }));
  first.script.emit(taskStarted('a1', 'toolu_agent', 'local_agent'));
  first.script.emit(ack('toolu_agent', 'Async agent launched successfully.', { status: 'async_launched', agentId: 'a1' }));
  first.script.emit(result());
  await waitFor(() => firstSent.some((message) => message.kind === 'complete'));
  assert.equal(first.script.released(), false, 'the first process is held for its agent');

  const sendNext = (options: AnyRecord = {}) => queryClaudeSDK(
    'what is 2+2',
    { sessionId: SESSION_ID, cwd, ...options },
    secondWriter as never,
    { ...context, createQuery: second.createQuery },
  );
  return { first, second, firstSent, secondSent, firstRun, sendNext };
}

const completes = (sent: NormalizedMessage[]) => sent.filter((message) => message.kind === 'complete').length;
const echo = (uuid: string) => ({
  type: 'user', session_id: NATIVE_ID, parent_tool_use_id: null, isReplay: true, uuid,
  message: { role: 'user', content: 'what is 2+2' },
});
const answer = (text: string) => ({
  type: 'assistant', session_id: NATIVE_ID, parent_tool_use_id: null,
  message: { role: 'assistant', content: [{ type: 'text', text }] },
});

test('a message sent while the process is held runs as a new turn in it, and the background work keeps going', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-runtime-hold-'));
  try {
    const { first, second, firstSent, secondSent, firstRun, sendNext } = await startHeldRun(cwd);

    const nextRun = sendNext();
    await waitFor(() => first.script.stdin.length === 2);
    assert.equal(second.script.started(), false, 'no second CLI is started');
    assert.deepEqual(first.script.stopped, [], 'the agent is not stopped');
    assert.equal(first.script.released(), false, 'and its process is not let go');
    const written = first.script.stdin[1];
    assert.deepEqual(written.message, { role: 'user', content: 'what is 2+2' });
    assert.equal(written.priority, undefined, 'a turn of its own, not a steer into one');

    // The CLI runs it as a new turn; its output goes to the new chat run.
    first.script.emit(init());
    first.script.emit(echo(String(written.uuid)));
    first.script.emit(answer('4'));
    first.script.emit(result());
    await nextRun;
    assert.equal(completes(secondSent), 1, 'the new chat run is reported complete');
    assert.ok(secondSent.some((message) => message.kind === 'text' && message.content === '4'));
    assert.equal(completes(firstSent), 1, 'the first chat run hears nothing more');
    assert.deepEqual(listClaudeSDKBackgroundWork().map((entry) => entry.tasks.map((task) => task.taskId)), [['a1']]);
    assert.equal(first.script.released(), false, 'still held for the agent');

    // The agent reports back as it would have without the new turn.
    first.script.emit(taskNotification('a1', 'toolu_agent', 'completed'));
    first.script.emit(result());
    await waitFor(() => first.script.released());
    first.script.end();
    await firstRun;
    assert.deepEqual(listClaudeSDKBackgroundWork(), []);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('a background task reporting in before the new message is read does not end the new turn', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-runtime-hold-'));
  try {
    const { first, secondSent, firstRun, sendNext } = await startHeldRun(cwd);

    const nextRun = sendNext();
    await waitFor(() => first.script.stdin.length === 2);
    // The CLI was already relaying the agent's result in a turn of its own.
    first.script.emit(taskNotification('a1', 'toolu_agent', 'completed'));
    first.script.emit(result());
    await settle();
    assert.equal(completes(secondSent), 0, 'the new turn has not run yet');
    assert.equal(first.script.released(), false, 'stdin stays open for it');

    first.script.emit(init());
    first.script.emit(echo(String(first.script.stdin[1].uuid)));
    first.script.emit(result());
    await nextRun;
    assert.equal(completes(secondSent), 1);
    await waitFor(() => first.script.released());
    first.script.end();
    await firstRun;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('a model picked for the new turn is set on the held process', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-runtime-hold-'));
  try {
    const { first, second, secondSent, firstRun, sendNext } = await startHeldRun(cwd);

    const nextRun = sendNext({ model: 'haiku' });
    await waitFor(() => first.script.stdin.length === 2);
    assert.deepEqual(first.script.modelsSet, ['haiku']);
    assert.equal(second.script.started(), false);

    first.script.emit(echo(String(first.script.stdin[1].uuid)));
    first.script.emit(result());
    await nextRun;
    assert.equal(completes(secondSent), 1);
    first.script.emit(taskNotification('a1', 'toolu_agent', 'stopped'));
    await waitFor(() => first.script.released());
    first.script.end();
    await firstRun;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('a turn whose tool emits no task events still holds on the static rule', async () => {
  await withRun(async ({ script }) => {
    script.emit(init());
    script.emit(toolUse('toolu_monitor', 'Monitor', { command: 'tail -f x', description: 'watch', timeout_ms: 1000 }));
    script.emit(ack('toolu_monitor', 'Monitor started', {}));
    script.emit(result());
    await settle();

    assert.equal(script.released(), false, 'Monitor reports no task, so the launch rule decides');
  });
});
