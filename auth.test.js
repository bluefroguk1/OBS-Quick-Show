import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAuth } from './auth.js';

const TOKEN = 'a'.repeat(32);
const KEY = createHash('sha256').update(TOKEN).digest('hex');

// One saved session, checked against a Twitch that gives these answers.
async function setup(t, { validate, refresh }) {
  const dir = mkdtempSync(join(tmpdir(), 'auth-'));
  const file = join(dir, 'sessions.json');
  writeFileSync(file, JSON.stringify({
    [KEY]: { userId: '1', login: 'streamer', access: 'old', refresh: 'r1', expires: Date.now() + 1e9 },
  }));
  const twitch = createServer((req, res) => {
    const [status, data] = req.url === '/oauth2/token' ? refresh : validate(req.headers.authorization.replace('OAuth ', ''));
    res.writeHead(status).end(JSON.stringify(data));
  });
  await new Promise((r) => twitch.listen(0, '127.0.0.1', r));
  t.after(() => { twitch.closeAllConnections(); twitch.close(); rmSync(dir, { recursive: true }); });
  const ended = [], errors = t.mock.method(console, 'error', () => {}).mock;
  const auth = createAuth(file, {
    publicUrl: 'http://x', clientId: 'client', clientSecret: 'secret', allowedUsers: ['streamer'],
    twitchUrl: `http://127.0.0.1:${twitch.address().port}`,
  }, (id, key) => ended.push(key));
  return { auth, file, ended, errors, saved: () => JSON.parse(readFileSync(file))[KEY] };
}
const user = (login = 'streamer') => [200, { client_id: 'client', user_id: '1', login }];
const expired = [401, { message: 'invalid access token' }];

test('refreshes an expired Twitch token', async (t) => {
  const { auth, ended, saved } = await setup(t, {
    validate: (access) => (access === 'new' ? user() : expired),
    refresh: [200, { access_token: 'new', refresh_token: 'r2' }],
  });
  await auth.check();
  assert.deepEqual([saved().access, saved().refresh, ended], ['new', 'r2', []]);
  assert.ok(auth.get(TOKEN));
});

test('logs out people who disconnected the app or renamed their account', async (t) => {
  const gone = await setup(t, { validate: () => expired, refresh: [400, { message: 'Invalid refresh token' }] });
  await gone.auth.check();
  assert.deepEqual([gone.auth.get(TOKEN), gone.saved(), gone.ended], [null, undefined, [KEY]]);

  const renamed = await setup(t, { validate: () => user('newname') });
  await renamed.auth.check();
  assert.deepEqual([renamed.auth.get(TOKEN), renamed.saved(), renamed.ended], [null, undefined, [KEY]]);
});

test('keeps people logged in when the problem is ours or at Twitch', async (t) => {
  for (const answers of [
    { validate: () => [500, {}] },
    { validate: () => expired, refresh: [400, { message: 'invalid client' }] },
    { validate: () => expired, refresh: [403, { message: 'invalid client secret' }] },
  ]) {
    const { auth, ended, errors } = await setup(t, answers);
    const before = errors.callCount();
    await auth.check();
    assert.equal(errors.callCount() - before, 1);
    assert.deepEqual(ended, []);
    assert.ok(auth.get(TOKEN));
  }
});

test('survives a disk that can’t be written to', async (t) => {
  const { auth, file, ended } = await setup(t, { validate: () => expired, refresh: [400, { message: 'Invalid refresh token' }] });
  mkdirSync(`${file}.tmp`); // makes every save fail
  await auth.check();
  assert.deepEqual([auth.get(TOKEN), ended], [null, [KEY]]);
});

test('starts with a damaged file', async (t) => {
  t.mock.method(console, 'error', () => {});
  const dir = mkdtempSync(join(tmpdir(), 'auth-'));
  t.after(() => rmSync(dir, { recursive: true }));
  writeFileSync(join(dir, 'sessions.json'), '');
  const auth = createAuth(join(dir, 'sessions.json'), { publicUrl: 'http://x', allowedUsers: [] }, () => {});
  assert.equal(auth.get(TOKEN), null);
});
