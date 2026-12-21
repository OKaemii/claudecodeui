import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * What a turn has to tell the owner's handover hook, and what a chat that carries on needs from the one before it.
 * Apart from handover.ts because the Claude runtime uses it, and that file imports the runtime.
 */

export const HANDOVER_STATE = process.env.COMMONS_STATE_DIR || path.join(os.homedir(), '.local/share/agent-commons');
/** The names the hook accepts for a note of ours: hs-commons checks the same pattern. */
export const noteName = /^web-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const continued = () => path.join(path.dirname(process.env.DATABASE_PATH || path.join(os.homedir(), '.cloudcli', 'auth.db')), 'handovers.json');

const KEPT = ['model', 'effort', 'permissionMode', 'toolsSettings'] as const;
const lastOptions = new Map<string, Record<string, unknown>>();
const windows = new Map<string, number>();

/** The environment of one chat's Claude process. Called as a turn starts, so it also keeps that turn's settings. */
export function handoverEnvironment(sessionId: string, options: Record<string, unknown>): Record<string, string> {
  const name = `web-${sessionId}`;
  if (!noteName.test(name)) {
    return {};
  }
  lastOptions.set(sessionId, Object.fromEntries(KEPT.filter((key) => options[key] !== undefined).map((key) => [key, options[key]])));
  return {
    HS_CLAUDE_WRAPPER: String(process.pid),
    HS_CLAUDE_NOTE: name,
    HS_CLAUDE_RELAY_RESTART: options.restartRelay === true ? '1' : '',
  };
}

export const turnOptions = (sessionId: string) => lastOptions.get(sessionId);
export const forgetTurn = (sessionId: string) => lastOptions.delete(sessionId);

/**
 * Writes how full a session's context is where the hook looks. In a terminal the status line does this.
 * The first turn of a chat does not know its window yet, so the window last seen for the same model stands in.
 */
export function reportContext(claudeSessionId: string | null | undefined, model: string | null, used: number, window: number | null): void {
  if (window && model) {
    windows.set(model, window);
  }
  const size = window || (model ? windows.get(model) : 0) || 0;
  const folder = path.join(HANDOVER_STATE, 'ctx');
  if (!claudeSessionId || !/^[\w-]+$/.test(claudeSessionId) || !size || !fs.existsSync(folder)) {
    return;
  }
  try {
    const file = path.join(folder, `${claudeSessionId}.json`);
    fs.writeFileSync(`${file}.tmp`, JSON.stringify({ pct: Math.round((used / size) * 1000) / 10, size, at: Date.now() / 1000 }));
    fs.renameSync(`${file}.tmp`, file);
  } catch (error) {
    console.warn('[Handover] The context could not be noted:', error instanceof Error ? error.message : String(error));
  }
}

export function readContinuations(): Record<string, string> {
  try {
    return JSON.parse(fs.readFileSync(continued(), 'utf8')) as Record<string, string>;
  } catch {
    return {};
  }
}

/** The chats that carried on, and in which chat. Kept on disk, so a phone that was asleep still finds the new one. */
export function rememberContinuation(from: string, to: string): void {
  const all = { ...readContinuations(), [from]: to };
  const staged = `${continued()}.tmp`;
  fs.writeFileSync(staged, JSON.stringify(Object.fromEntries(Object.entries(all).slice(-200))), { mode: 0o600 });
  fs.renameSync(staged, continued());
}

/** The event that moves a page from a chat to the one it carried on in, or null. Sent live and on every subscribe. */
export function continuedEvent(sessionId: string) {
  const next = readContinuations()[sessionId];
  return next ? { kind: 'session_continued' as const, sessionId, nextSessionId: next, timestamp: new Date().toISOString() } : null;
}
