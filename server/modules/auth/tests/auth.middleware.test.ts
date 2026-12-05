import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// Isolated database and secret, set before the middleware module loads them.
process.env.DATABASE_PATH = path.join(os.tmpdir(), `auth-middleware-test-${process.pid}.db`);
process.env.JWT_SECRET = 'test-secret';

const { userDb } = await import('@/modules/database/index.js');
const { authenticateToken, generateToken } = await import('../auth.middleware.js');

type CapturedResponse = { status?: number; headers: Record<string, string>; body?: unknown };

/** Runs the middleware with a bearer token and records what it answered. */
async function runWithToken(token: string): Promise<{ response: CapturedResponse; calledNext: boolean }> {
  const response: CapturedResponse = { headers: {} };
  let calledNext = false;
  const res = {
    setHeader: (name: string, value: string) => { response.headers[name] = value; },
    status: (code: number) => { response.status = code; return res; },
    json: (body: unknown) => { response.body = body; return res; },
  };
  await authenticateToken({ headers: { authorization: `Bearer ${token}` }, query: {} }, res, () => { calledNext = true; });
  return { response, calledNext };
}

test('a locked database while checking a valid login answers 503 and keeps the session', async (t) => {
  t.mock.method(userDb, 'getUserById', () => {
    throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
  });

  const { response, calledNext } = await runWithToken(generateToken({ id: 1, username: 'someone' }));

  assert.equal(calledNext, false);
  assert.equal(response.status, 503);
  // No X-Auth-Error: the page only ends the session when that header is set.
  assert.equal(response.headers['X-Auth-Error'], undefined);
});

test('a forged token is still rejected as an invalid login', async () => {
  const { response } = await runWithToken('not-a-real-token');

  assert.equal(response.status, 401);
  assert.equal(response.headers['X-Auth-Error'], 'invalid-token');
});
