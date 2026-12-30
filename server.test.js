import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from './server.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

async function listen(t, server) {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}
// Stands in for Twitch. The code it accepts is the username to log in as.
const fakeTwitch = () => createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const form = new URLSearchParams(body);
  const reply = (status, data) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
  if (req.url === '/oauth2/token') {
    const valid = form.get('client_secret') === 'secret' && form.get('grant_type') === 'authorization_code'
      && form.get('redirect_uri') === 'https://show.example/auth/callback' && form.get('code') !== 'bad';
    return valid ? reply(200, { access_token: form.get('code'), refresh_token: 'good' }) : reply(400, {});
  }
  const login = req.headers.authorization.replace('OAuth ', '');
  return reply(200, { client_id: 'client', login, user_id: `id-${login}` });
});
async function start(t, dir, allowedUsers = ['streamer', 'other']) {
  const app = createApp(dir, {
    publicUrl: 'https://show.example', clientId: 'client', clientSecret: 'secret', allowedUsers,
    twitchUrl: await listen(t, fakeTwitch()),
  });
  const base = await listen(t, app);
  const cookies = (res) => res.headers.getSetCookie().map((c) => c.split(';')[0]);
  async function login(code, { state, error } = {}) {
    const begin = await fetch(`${base}/auth/login`, { redirect: 'manual' });
    const real = new URL(begin.headers.get('location')).searchParams.get('state');
    const query = new URLSearchParams({ state: state ?? real, ...(error ? { error } : { code }) });
    const res = await fetch(`${base}/auth/callback?${query}`, { redirect: 'manual', headers: { cookie: cookies(begin)[0] } });
    return { to: res.headers.get('location'), cookie: cookies(res).find((c) => c.startsWith('session=')), raw: res.headers.getSetCookie() };
  }
  const { cookie } = await login('streamer');
  const call = (method, path, body, as = cookie) => fetch(base + path, {
    method, headers: { cookie: as }, body: body && !Buffer.isBuffer(body) ? JSON.stringify(body) : body,
  });
  // Resolves with the first state, past or future, that matches.
  async function follow(path, as) {
    const reader = (await call('GET', path, undefined, as)).body.getReader();
    let text = '';
    return {
      close: () => reader.cancel(),
      async until(matches) {
        for (;;) {
          const end = text.indexOf('\n\n');
          if (end < 0) { text += new TextDecoder().decode((await reader.read()).value); continue; }
          const state = JSON.parse(text.slice(6, end));
          text = text.slice(end + 2);
          if (matches(state)) return state;
        }
      },
    };
  }
  return { app, base, call, follow, login };
}
function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'overlay-'));
  t.after(() => rmSync(dir, { recursive: true }));
  return dir;
}
const upload = async (call) => (await (await call('PUT', '/api/image', PNG)).json()).id;

test('load, show, hide and reshow', { timeout: 5000 }, async (t) => {
  const { base, call, follow } = await start(t, tempDir(t));
  const control = await follow('/api/events');
  const { id, overlayKey, overlays } = await control.until(() => true);
  assert.equal(overlays, 0);
  assert.match(overlayKey, /^[a-km-np-z2-9]{8}$/);
  const source = `/o/${overlayKey}`;
  assert.equal((await fetch(`${base}${source}?layer-width=1920&layer-height=1080`)).status, 200, 'the link dragged into OBS opens');
  const overlay = await follow(`${source}/events`);
  await control.until((s) => s.overlays === 1);

  const first = await upload(call);
  assert.equal((await overlay.until((s) => s.current === first)).showAt, null, 'a new image starts hidden');
  const image = await fetch(`${base}${source}/image/${first}`);
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), PNG);

  await call('POST', `${source}/ready`, { image: first });
  await control.until((s) => s.ready);

  assert.equal((await call('PUT', '/api/show', { image: first, durationMs: 10000 })).status, 204);
  const timed = await overlay.until((s) => s.showAt);
  assert.equal(timed.hideAt - timed.showAt, 10000);
  assert.equal(timed.images, undefined, 'the overlay URL must not reveal the recent images');

  const second = await upload(call);
  assert.equal((await overlay.until((s) => s.current === second)).showAt, null, 'loading an image hides the old one');
  assert.equal((await call('PUT', '/api/show', { image: first })).status, 409, 'never show an image the user did not see');

  assert.equal((await call('PUT', '/api/current', { image: first })).status, 204);
  assert.equal((await call('PUT', '/api/show', { image: first })).status, 204);
  assert.equal((await overlay.until((s) => s.showAt)).hideAt, null);
  assert.equal((await call('DELETE', '/api/show')).status, 204);
  await overlay.until((s) => s.showAt === null);

  await overlay.close();
  await control.until((s) => s.overlays === 0 && !s.ready);

  const old = await follow(`${source}/events`);
  await control.until((s) => s.overlays === 1);
  assert.equal((await call('PUT', '/api/overlay-link')).status, 204);
  await old.until((s) => s.revoked);
  const after = await control.until((s) => s.overlayKey !== overlayKey);
  assert.equal(after.overlays, 0);
  assert.equal(after.current, first);
  await (await follow(`${source}/events`)).until((s) => s.revoked);
  assert.equal((await fetch(`${base}${source}/image/${first}`)).status, 404);
  assert.equal((await fetch(`${base}/o/${after.overlayKey}/image/${first}`)).status, 200);
  assert.equal((await fetch(`${base}/o/${id}/${after.overlayKey}/image/${first}`)).status, 200, 'URLs from earlier versions');
});

test('deleting an image from the history removes it from the server', { timeout: 5000 }, async (t) => {
  const dir = tempDir(t);
  const { base, call, follow } = await start(t, dir);
  const control = await follow('/api/events');
  await call('PUT', '/api/mod-link');
  const { id, overlayKey, modKey } = await control.until((s) => s.modKey);
  const [kept, gone] = [await upload(call), await upload(call)];
  await call('PUT', '/api/show', { image: gone });
  const joined = await fetch(`${base}/mod/${modKey}`, { redirect: 'manual' });
  const sam = joined.headers.get('set-cookie').split(';')[0];
  assert.equal((await call('DELETE', `/mod/api/image/${gone}`, undefined, sam)).status, 404, 'only the owner can delete');
  assert.equal((await call('DELETE', `/api/image/${gone}`, undefined, '')).status, 401);
  assert.equal(existsSync(join(dir, id, gone)), true);

  assert.equal((await call('DELETE', `/api/image/${gone}`)).status, 204);
  const state = await control.until((s) => s.images.length === 1 && s.current === null);
  assert.deepEqual([state.images, state.current, state.showAt], [[kept], null, null], 'taken off the stream');
  assert.equal(existsSync(join(dir, id, gone)), false, 'the file is gone from disk');
  assert.doesNotMatch(readFileSync(join(dir, id, 'state.json'), 'utf8'), new RegExp(gone));
  assert.equal((await call('GET', `/api/image/${gone}`)).status, 404);
  assert.equal((await fetch(`${base}/o/${overlayKey}/image/${gone}`)).status, 404);
  assert.equal(existsSync(join(dir, id, kept)), true);
  assert.equal((await call('DELETE', `/api/image/${gone}`)).status, 404);
});

test('Twitch login and log out', { timeout: 5000 }, async (t) => {
  const dir = tempDir(t);
  const { base, call, follow, login } = await start(t, dir);
  const html = async (cookie = '') => (await fetch(base, { headers: { cookie } })).text();
  assert.match(await html(), /Log in with Twitch/);
  const manifest = await (await fetch(`${base}/manifest.webmanifest`)).json();
  for (const { src } of manifest.icons) assert.equal((await fetch(base + src)).headers.get('content-type'), 'image/png');

  assert.deepEqual([(await login('stranger')).to, (await login('stranger')).cookie], ['/?error=not-allowed', undefined]);
  assert.equal((await login('streamer', { state: 'f'.repeat(32) })).to, '/?error=failed');
  assert.equal((await login('streamer', { error: 'access_denied' })).to, '/?error=cancelled');
  assert.equal((await fetch(`${base}/auth/callback?code=streamer`, { redirect: 'manual' })).headers.get('location'), '/?error=failed');
  t.mock.method(console, 'error', () => {});
  assert.equal((await login('bad')).to, '/?error=failed');

  const phone = await login('streamer');
  assert.equal(phone.to, '/');
  assert.match(phone.raw.at(-1), /; HttpOnly; SameSite=Lax; .*; Secure$/);
  assert.match(await html(phone.cookie), /id="settings"/);
  const [pcPage, phonePage] = [await follow('/api/events'), await follow('/api/events', phone.cookie)];
  const [pcState, phoneState] = [await pcPage.until(() => true), await phonePage.until(() => true)];
  assert.equal(phoneState.login, 'streamer');
  assert.equal(phoneState.overlayKey, pcState.overlayKey, 'every device gets the same channel');
  const other = await (await follow('/api/events', (await login('other')).cookie)).until(() => true);
  assert.notEqual(other.id, pcState.id);

  assert.equal((await call('POST', '/api/logout', undefined, phone.cookie)).status, 204);
  await phonePage.until((s) => s.revoked);
  assert.equal((await call('DELETE', '/api/show', undefined, phone.cookie)).status, 401);
  assert.match(await html(phone.cookie), /Log in with Twitch/);
  assert.equal((await call('DELETE', '/api/show')).status, 204, 'other devices stay logged in');

  const again = await login('streamer');
  const back = await (await follow('/api/events', again.cookie)).until(() => true);
  assert.deepEqual([back.id, back.overlayKey], [pcState.id, pcState.overlayKey], 'the overlay URL survives logging out');

  const restarted = await start(t, dir);
  assert.equal((await restarted.call('DELETE', '/api/show', undefined, again.cookie)).status, 204, 'sessions survive a restart');
  const removed = await start(t, dir, ['other']);
  assert.equal((await removed.call('DELETE', '/api/show', undefined, again.cookie)).status, 401, 'removing a user locks them out');
});

test('rejects bad input and other people', { timeout: 5000 }, async (t) => {
  const { base, call, follow, login } = await start(t, tempDir(t));
  const { id } = await (await follow('/api/events')).until(() => true);
  const image = await upload(call);

  // Another allowed account has its own channel, and can't see or control this one.
  const { cookie: other } = await login('other');
  assert.equal((await call('PUT', '/api/show', { image })).status, 204);
  const theirs = await (await follow('/api/events', other)).until(() => true);
  assert.deepEqual([theirs.id === id, theirs.images, theirs.current], [false, [], null]);
  assert.equal((await call('GET', `/api/image/${image}`, undefined, other)).status, 404);
  assert.equal((await call('PUT', '/api/current', { image }, other)).status, 404);
  assert.equal((await call('PUT', '/api/show', { image }, other)).status, 409);
  await call('DELETE', '/api/show', undefined, other);
  const mine = await (await follow('/api/events')).until(() => true);
  assert.deepEqual([mine.current, mine.showAt !== null], [image, true], 'the other account hid nothing here');

  assert.equal((await call('PUT', '/api/image', Buffer.from('<svg onload="alert(1)"/>'))).status, 415);
  assert.equal((await call('PUT', '/api/image', Buffer.alloc(10 * 1024 * 1024 + 1))).status, 413);
  for (const durationMs of [0, -1, '5', 1.5]) {
    assert.equal((await call('PUT', '/api/show', { image, durationMs })).status, 400, String(durationMs));
  }
  const refused = await fetch(`${base}/api/show`, { method: 'DELETE' });
  assert.deepEqual([refused.status, await refused.json()], [401, { error: 'Log in again to continue.' }]);

  // A proxy may pass an upload on without saying how big it is.
  const chunked = (size) => fetch(`${base}/api/image`, {
    method: 'PUT', duplex: 'half', headers: { cookie },
    body: new ReadableStream({ start(c) { c.enqueue(PNG); if (size) c.enqueue(Buffer.alloc(size)); c.close(); } }),
  });
  const { cookie } = await login('streamer');
  assert.equal((await chunked(0)).status, 200);
  const tooLarge = await chunked(10 * 1024 * 1024);
  assert.deepEqual([tooLarge.status, await tooLarge.json()], [413, { error: 'Too large. The limit is 10 MB.' }]);
  assert.equal((await call('PUT', '/api/image')).status, 400);

  const errors = t.mock.method(console, 'error', () => {}).mock;
  const cancelled = new AbortController();
  const slow = new ReadableStream({ start(c) { c.enqueue(PNG); } });
  const sending = fetch(`${base}/api/image`, {
    method: 'PUT', body: slow, duplex: 'half', signal: cancelled.signal, headers: { cookie: (await login('streamer')).cookie, 'content-length': '5000' },
  });
  setTimeout(() => cancelled.abort(), 50);
  await assert.rejects(sending);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(errors.callCount(), 0, 'a cancelled upload is not a server error');
  // The channel ID appears in shared links, so it must not work as a session.
  assert.equal((await call('PUT', '/api/show', { image }, `session=${id}`)).status, 401);
});

test('shareable link: control, count, and kick out on regenerate', { timeout: 5000 }, async (t) => {
  const { base, call, follow } = await start(t, tempDir(t));
  const owner = await follow('/api/events');
  assert.equal((await owner.until(() => true)).modKey, null);
  await call('PUT', '/api/mod-link');
  const { id, overlayKey, modKey } = await owner.until((s) => s.modKey);
  const open = (key, as = '') => fetch(`${base}/mod/${id}/${key}`, { redirect: 'manual', headers: { cookie: as } });
  const join = async (as) => (await open(modKey, as)).headers.get('set-cookie').split(';')[0];
  const [sam, alex] = [await join(), await join()];
  assert.notEqual(sam, alex);
  assert.equal(await join(sam), sam, 'reopening the link is still the same person');

  const samPage = await follow('/mod/api/events', sam);
  const seen = await samPage.until(() => true);
  assert.equal(seen.modKey ?? seen.overlayKey, undefined, 'only the owner sees the keys');
  const samTab = await follow('/mod/api/events', sam);
  const alexPage = await follow('/mod/api/events', alex);
  await owner.until((s) => s.people === 2);
  await alexPage.close();
  await owner.until((s) => s.people === 1);

  const image = await upload((method, path, body) => call(method, `/mod${path}`, body, sam));
  assert.equal((await call('PUT', '/mod/api/show', { image }, sam)).status, 204);
  await owner.until((s) => s.current === image && s.showAt);
  assert.equal((await call('GET', `/mod/api/image/${image}`, undefined, sam)).status, 200);
  for (const link of ['mod-link', 'overlay-link']) {
    assert.equal((await call('PUT', `/mod/api/${link}`, undefined, sam)).status, 404, 'only the owner can regenerate');
  }

  assert.equal((await call('PUT', '/api/mod-paused', { paused: 'no' })).status, 400);
  assert.equal((await call('PUT', '/mod/api/mod-paused', { paused: true }, sam)).status, 404);
  assert.equal((await call('PUT', '/api/mod-paused', { paused: true })).status, 204);
  await samPage.until((s) => s.revoked);
  const paused = await owner.until((s) => s.modPaused && s.people === 0);
  assert.equal(paused.modKey, modKey, 'pausing keeps the same link');
  assert.equal((await call('DELETE', '/mod/api/show', undefined, sam)).status, 403);
  assert.match(await (await call('GET', '/mod', undefined, sam)).text(), /is paused/);
  await (await follow('/mod/api/events', sam)).until((s) => s.revoked);
  const kim = await join(); // opening the link while it is paused still works once it is unpaused
  await call('PUT', '/api/mod-paused', { paused: false });
  assert.equal((await call('DELETE', '/mod/api/show', undefined, kim)).status, 204);
  const samBack = await follow('/mod/api/events', sam);
  await owner.until((s) => s.people === 1);

  await call('PUT', '/api/mod-link');
  await samBack.until((s) => s.revoked);
  await samTab.until((s) => s.revoked);
  const after = await owner.until((s) => s.modKey !== modKey && s.people === 0);
  assert.equal(after.overlayKey, overlayKey, 'the overlay URL stays the same');
  assert.equal(after.current, image);
  assert.equal((await call('DELETE', '/mod/api/show', undefined, sam)).status, 401);
  assert.equal((await call('GET', '/mod', undefined, sam)).status, 403);
  assert.equal((await open(modKey)).status, 403);
  await (await follow('/mod/api/events', sam)).until((s) => s.revoked);
  assert.equal((await open(after.modKey)).status, 302);
  const short = await fetch(`${base}/mod/${after.modKey}`, { redirect: 'manual' });
  assert.equal(short.status, 302);
  const cookie = short.headers.get('set-cookie').split(';')[0];
  assert.equal((await call('DELETE', '/mod/api/show', undefined, cookie)).status, 204);
});

test('a request started before the link was replaced is refused', { timeout: 5000 }, async (t) => {
  const { app, base, call, follow } = await start(t, tempDir(t));
  const owner = await follow('/api/events');
  const [first, second] = [await upload(call), await upload(call)];
  for (const [path, image] of [['show', second], ['current', first]]) {
    await call('PUT', '/api/mod-link');
    const { id, modKey } = await owner.until((s) => s.modKey);
    const joined = await fetch(`${base}/mod/${id}/${modKey}`, { redirect: 'manual' });
    const body = JSON.stringify({ image });
    let rest;
    const slow = new ReadableStream({ start(c) { c.enqueue(Buffer.from(body[0])); rest = c; } });
    const arrived = once(app, 'request');
    const answer = fetch(`${base}/mod/api/${path}`, {
      method: 'PUT', duplex: 'half', headers: { cookie: joined.headers.get('set-cookie').split(';')[0] }, body: slow,
    });
    await arrived;
    await call('PUT', '/api/mod-link');
    await owner.until((s) => s.modKey !== modKey);
    rest.enqueue(Buffer.from(body.slice(1)));
    rest.close();
    assert.equal((await answer).status, 401, path);
  }
});

test('a closed page that stopped reading does not crash the server', { timeout: 5000 }, async (t) => {
  const timers = t.mock.method(globalThis, 'setInterval').mock;
  const { app, call, follow } = await start(t, tempDir(t));
  const opened = once(app, 'request');
  await follow('/api/events');
  const [, res] = await opened;
  const errors = [];
  res.on('error', (e) => errors.push(e.code));
  res.socket._write = res.socket._writev = () => {}; // nothing gets through, as with a stalled connection
  assert.equal((await call('POST', '/api/logout')).status, 204);
  assert.deepEqual([res.writableEnded, res.writableFinished], [true, false]);
  timers.calls.find((c) => c.arguments[1] === 25_000).arguments[0](); // the ping, without the wait
  await new Promise(setImmediate);
  assert.deepEqual(errors, []);
});

test('approve or decline images from the shareable link', { timeout: 5000 }, async (t) => {
  const dir = tempDir(t);
  const { base, call, follow } = await start(t, dir);
  const owner = await follow('/api/events');
  await call('PUT', '/api/mod-link');
  const { id, overlayKey, modKey } = await owner.until((s) => s.modKey);
  const joined = await fetch(`${base}/mod/${id}/${modKey}`, { redirect: 'manual' });
  const sam = joined.headers.get('set-cookie').split(';')[0];
  const asSam = (method, path, body) => call(method, `/mod${path}`, body, sam);

  const [mine, theirs] = [await upload(call), await upload(asSam)];
  assert.deepEqual((await owner.until((s) => s.current === theirs)).fromMods, [theirs], 'marks only images from the link');

  assert.equal((await call('PUT', '/api/mod-approval', { approval: 'yes' })).status, 400);
  assert.equal((await asSam('PUT', '/api/mod-approval', { approval: false })).status, 404, 'only the owner can change it');
  assert.equal((await call('PUT', '/api/mod-approval', { approval: true })).status, 204);
  await call('PUT', '/api/current', { image: mine });
  await call('PUT', '/api/show', { image: mine });

  const waiting = [];
  for (let i = 0; i < 5; i++) waiting.push(await upload(asSam));
  assert.equal((await asSam('PUT', '/api/image', PNG)).status, 409, 'the waiting list is limited');
  const state = await owner.until((s) => s.pending.length === 5);
  assert.deepEqual(state.pending, waiting);
  assert.deepEqual([state.current, state.images], [mine, [theirs, mine]], 'a suggestion changes nothing on stream');
  assert.ok(state.showAt);
  assert.equal((await fetch(`${base}/o/${id}/${overlayKey}/image/${waiting[0]}`)).status, 404, 'OBS cannot load it');
  assert.equal((await call('GET', `/api/image/${waiting[0]}`)).status, 200);

  assert.equal((await asSam('PUT', '/api/show', { image: mine })).status, 403);
  assert.equal((await asSam('PUT', '/api/current', { image: theirs })).status, 403);
  assert.equal((await asSam('PUT', '/api/suggestion', { image: waiting[0], approve: true })).status, 404);
  assert.equal((await call('PUT', '/api/current', { image: waiting[0] })).status, 404, 'it must be approved first');
  assert.equal((await asSam('DELETE', '/api/show')).status, 204, 'mods can still hide');

  assert.equal((await call('PUT', '/api/suggestion', { image: waiting[0] })).status, 400);
  assert.equal((await call('PUT', '/api/suggestion', { image: waiting[0], approve: true })).status, 204);
  const approved = await owner.until((s) => s.current === waiting[0]);
  assert.equal(approved.showAt, null, 'approving loads it hidden');
  assert.deepEqual([approved.pending, approved.fromMods], [waiting.slice(1), [waiting[0], theirs]]);
  assert.equal((await call('PUT', '/api/suggestion', { image: waiting[1], approve: false })).status, 204);
  assert.ok(!existsSync(join(dir, id, waiting[1])));
  assert.equal((await call('PUT', '/api/suggestion', { image: waiting[1], approve: true })).status, 404);

  await start(t, dir);
  assert.ok(existsSync(join(dir, id, waiting[2])), 'waiting images survive a restart');
  const file = join(dir, id, 'state.json');
  const saved = JSON.parse(readFileSync(file));
  for (const i of saved.pending) i.uploadedAt -= 24 * 60 * 60 * 1000;
  writeFileSync(file, JSON.stringify(saved));
  await start(t, dir);
  const after = JSON.parse(readFileSync(file));
  assert.deepEqual([after.pending, after.current], [[], waiting[0]]);
  assert.ok(!existsSync(join(dir, id, waiting[2])), 'and are deleted after 24 hours');
});

test('keeps five images and deletes them after 24 hours', { timeout: 5000 }, async (t) => {
  const dir = tempDir(t);
  const { call, follow } = await start(t, dir);
  const control = await follow('/api/events');
  const { id, overlayKey } = await control.until(() => true);
  const ids = [];
  for (let i = 0; i < 6; i++) ids.push(await upload(call));
  const { images } = await control.until((s) => s.current === ids[5]);
  assert.deepEqual(images, ids.slice(1).reverse());
  assert.ok(!existsSync(join(dir, id, ids[0])));

  const file = join(dir, id, 'state.json');
  const age = (n) => {
    const state = JSON.parse(readFileSync(file));
    for (const i of state.images.slice(0, n)) i.uploadedAt -= 24 * 60 * 60 * 1000;
    writeFileSync(file, JSON.stringify(state));
  };
  writeFileSync(join(dir, id, 'f'.repeat(32)), 'left behind by a crash');
  age(1); // the current one
  await start(t, dir);
  const state = JSON.parse(readFileSync(file));
  assert.equal(state.current, null);
  assert.equal(state.images.length, 4);
  assert.deepEqual(readdirSync(join(dir, id)).sort(), [...ids.slice(1, 5), 'state.json'].sort());
  assert.ok(!existsSync(join(dir, id, ids[5])));

  age(5);
  await start(t, dir);
  const empty = JSON.parse(readFileSync(file));
  assert.deepEqual(empty.images, []);
  assert.equal(empty.overlayKey, overlayKey, 'the overlay URL outlives the images');
  assert.deepEqual(readdirSync(join(dir, id)), ['state.json']);
});
