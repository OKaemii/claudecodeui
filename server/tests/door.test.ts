import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';

import { WebSocket } from 'ws';

import { cameOverItsOwnNetwork, readExtraAddresses } from '../door.js';

// These run the real server, so an update that drops one of the checks from index.ts fails here.
const PORT = 38_417;
const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'door-test-')));
// Any address of this machine that is not loopback stands in for the ZeroTier one.
const outside = Object.values(os.networkInterfaces()).flat().find((card) => card?.family === 'IPv4' && !card.internal)?.address;
let server: ChildProcess;

type Answer = { status: number; headers: http.IncomingHttpHeaders; body: string };

function ask(address: string, route: string, options: { headers?: Record<string, string>; body?: unknown } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: address, port: PORT, path: route, method: options.body ? 'POST' : 'GET',
      headers: { ...(options.body ? { 'content-type': 'application/json' } : {}), ...options.headers },
    }, (response) => {
      let body = '';
      response.on('data', (part) => { body += part; });
      response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body }));
    });
    request.on('error', reject);
    request.end(options.body ? JSON.stringify(options.body) : undefined);
  });
}

function openSocket(origin: string, token: string): Promise<string> {
  return new Promise((resolve) => {
    const socket = new WebSocket(`ws://127.0.0.1:${PORT}/ws?token=${token}`, { origin });
    socket.on('open', () => { socket.close(); resolve('open'); });
    socket.on('error', () => resolve('refused'));
  });
}

before(async () => {
  server = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    env: {
      ...process.env, HOME: home, DATABASE_PATH: path.join(home, 'test.db'), TSX_TSCONFIG_PATH: 'server/tsconfig.json',
      HOST: '127.0.0.1', SERVER_PORT: String(PORT), ALSO_LISTEN: outside ?? '', CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    },
    stdio: 'ignore',
  });
  for (let tries = 0; tries < 200; tries += 1) {
    if (await ask('127.0.0.1', '/health').then(() => true, () => false)) return;
    await new Promise((resolve) => { setTimeout(resolve, 100); });
  }
  throw new Error('The server did not start');
});

after(() => {
  server?.kill('SIGKILL');
  rmSync(home, { recursive: true, force: true });
});

const account = { username: 'owner', password: 'a long password' };

test('another website gets nothing, by its Origin or by a name that points here', async () => {
  assert.equal((await ask('127.0.0.1', '/api/auth/status')).status, 200);
  const foreign = await ask('127.0.0.1', '/api/auth/status', { headers: { origin: 'https://example.com' } });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.headers['access-control-allow-origin'], undefined);
  assert.equal((await ask('127.0.0.1', '/', { headers: { host: `evil.example:${PORT}` } })).status, 403);
});

test('the first account is made on this machine only', { skip: !outside }, async () => {
  assert.equal((await ask(outside!, '/api/auth/register', { body: account })).status, 403);
  assert.equal((await ask(outside!, '/API/auth/Register/', { body: account })).status, 403);
  assert.match((await ask('127.0.0.1', '/api/auth/status')).body, /"needsSetup":true/);
});

test('a socket from another website is refused, even with a good token', async () => {
  const { token } = JSON.parse((await ask('127.0.0.1', '/api/auth/register', { body: account })).body) as { token: string };
  assert.equal(await openSocket(`http://127.0.0.1:${PORT}`, token), 'open');
  assert.equal(await openSocket('https://example.com', token), 'refused');
});

test('five wrong passwords close the login for that address, also when sent at once', { skip: !outside }, async () => {
  const wrong = { username: account.username, password: 'not the password' };
  const answers = await Promise.all(Array.from({ length: 12 }, () => ask(outside!, '/api/auth/login', { body: wrong })));
  assert.equal(answers.filter((answer) => answer.status === 401).length, 5);
  const right = await ask(outside!, '/api/auth/login', { body: account });
  assert.equal(right.status, 429);
  assert.ok(Number(right.headers['retry-after']) > 800);
  assert.equal((await ask('127.0.0.1', '/api/auth/login', { body: account })).status, 200, 'the owner at the computer was locked out');
});

test('an extra address answers only its own network, and a wildcard is refused', () => {
  const cards = { zt0: [{ address: '10.9.0.4', cidr: '10.9.0.4/24', family: 'IPv4' }] } as unknown as ReturnType<typeof os.networkInterfaces>;
  assert.equal(cameOverItsOwnNetwork('10.9.0.4', '::ffff:10.9.0.20', cards), true);
  assert.equal(cameOverItsOwnNetwork('10.9.0.4', '192.168.50.7', cards), false);
  assert.equal(cameOverItsOwnNetwork('192.168.50.9', '192.168.50.7', cards), false);
  assert.throws(() => readExtraAddresses('0.0.0.0'));
  assert.throws(() => readExtraAddresses('10.9.0.4, ::'));
});
