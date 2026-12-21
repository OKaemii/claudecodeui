import fs from 'node:fs';
import path from 'node:path';

import { sessionsDb, userDb } from '@/modules/database/index.js';
import { providerRuntimeService, sessionsService } from '@/modules/providers/index.js';
import { broadcastSessionUpserted, broadcastToConnectedClients, chatRunRegistry, runDetachedChatTurn } from '@/modules/websocket/index.js';

import { continuedEvent, forgetTurn, HANDOVER_STATE, noteName, readContinuations, rememberContinuation, turnOptions } from './handover-turns.js';

/**
 * Carries a chat on by itself when its session hands over.
 *
 * The owner's Stop hook (`hs-commons handover`) has Claude write a handover file once its context is more than half
 * full, and then leaves a note saying where a fresh session should start. In a terminal, `hs-claude` reads that note.
 * Here this server does: it ends the old session, starts a new chat with the note's words and the old chat's settings,
 * and tells every page that shows the old chat where it went.
 */

const NOTES = path.join(HANDOVER_STATE, 'restart');
const LOOK_MS = 2_000;
const RELAY_WAIT_MS = 15_000;
const LONGEST_CHAIN = 20; // a runaway guard, the same as hs-claude's

type Note = { cwd: string; prompt: string; relay?: number };

function chainLength(sessionId: string): number {
  const before = new Map(Object.entries(readContinuations()).map(([from, to]) => [to, from]));
  let length = 0;
  for (let at = before.get(sessionId); at && length <= LONGEST_CHAIN; at = before.get(at)) length += 1;
  return length;
}

async function gone(pid: number): Promise<void> {
  for (const end = Date.now() + RELAY_WAIT_MS; Date.now() < end;) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => { setTimeout(resolve, 250); });
  }
}

async function carryOn(file: string, runtime: typeof providerRuntimeService): Promise<void> {
  const sessionId = file.slice('web-'.length, -'.json'.length);
  if (chatRunRegistry.isProcessing(sessionId)) {
    return; // the turn that wrote the note is still being reported
  }
  const note = JSON.parse(fs.readFileSync(path.join(NOTES, file), 'utf8')) as Note;
  fs.unlinkSync(path.join(NOTES, file)); // before anything waits, so no other look takes it and no failure repeats
  const session = sessionsDb.getSessionById(sessionId);
  if (!session || typeof note.prompt !== 'string' || !fs.statSync(note.cwd).isDirectory()) {
    throw new Error(`the note for chat ${sessionId} does not fit a chat here`);
  }
  if (chainLength(sessionId) >= LONGEST_CHAIN) {
    throw new Error(`chat ${sessionId} is the end of ${LONGEST_CHAIN} handovers in a row, so it waits for the owner`);
  }
  // A process held open for background work would keep the old Commons relay alive beside the new one.
  if (runtime.hasBackgroundWork(sessionId)) {
    await runtime.abort('claude', sessionId);
  }
  const relay = Number(note.relay) || 0;
  if (relay > 1) {
    await gone(relay);
  }
  const options = turnOptions(sessionId) ?? { model: session.model, effort: session.effort, permissionMode: session.permission_mode };
  forgetTurn(sessionId);
  const next = sessionsService.createAppSession('claude', note.cwd, note.prompt);
  rememberContinuation(sessionId, next.sessionId);
  console.log(`[Handover] Chat ${sessionId} carries on as ${next.sessionId}`);
  const turn = runDetachedChatTurn(
    { sessionId: next.sessionId, userId: userDb.getFirstUser()?.id ?? null, content: note.prompt, options: { ...options, restartRelay: relay > 1 } },
    { runtime },
  );
  await broadcastSessionUpserted(next.sessionId);
  broadcastToConnectedClients(JSON.stringify(continuedEvent(sessionId)));
  const { error } = await turn;
  if (error) {
    throw new Error(`the chat that carries on ${sessionId} stopped: ${error}`);
  }
}

/** One look for notes. Each is taken once, and one that fails never holds up another. */
export async function takeNotes(runtime = providerRuntimeService): Promise<void> {
  let files: string[];
  try {
    files = fs.readdirSync(NOTES).filter((file) => noteName.test(file.replace(/\.json$/, '')) && file.endsWith('.json'));
  } catch {
    return; // no Agent Commons on this machine
  }
  await Promise.all(files.map(async (file) => {
    try {
      await carryOn(file, runtime);
    } catch (error) {
      console.error('[Handover]', error instanceof Error ? error.message : String(error));
    }
  }));
}

/** Used by the server entrypoint. */
export function watchHandovers(): void {
  setInterval(() => void takeNotes(), LOOK_MS).unref();
}
