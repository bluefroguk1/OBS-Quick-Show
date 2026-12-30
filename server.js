import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createAuth, SESSION_MS } from './auth.js';
import { writeJson } from './write-json.js';

const MAX_IMAGE = 10 * 1024 * 1024;
const KEEP_IMAGES = 5;
const MAX_PENDING = 5;
const KEEP_MS = 24 * 60 * 60 * 1000;
const EMPTY = {
  images: [], pending: [], current: null, showAt: null, hideAt: null,
  overlayKey: null, modKey: null, modPaused: false, modApproval: false,
};
const HIDDEN = { showAt: null, hideAt: null };
const PAGES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/live.js': ['live.js', 'text/javascript; charset=utf-8'],
  '/image.js': ['image.js', 'text/javascript; charset=utf-8'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/icon-192.png': ['icon-192.png', 'image/png'],
  '/icon-512.png': ['icon-512.png', 'image/png'],
};
const page = (name) => readFileSync(new URL(`./public/${name}`, import.meta.url));

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// Trust the bytes, not the client's content type. SVG is excluded because it can carry scripts.
function imageType(b) {
  const text = b.toString('latin1', 0, 12);
  if (text.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (text.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (/^GIF8[79]a/.test(text)) return 'image/gif';
  if (/^RIFF[^]{4}WEBP/.test(text)) return 'image/webp';
  throw new HttpError(415, 'Use a PNG, JPEG, GIF or WebP image.');
}

async function readBody(req, max) {
  const check = (size) => { if (size > max) throw new HttpError(413, `Too large. The limit is ${max / 1024 / 1024} MB.`); };
  check(Number(req.headers['content-length'])); // refuses a large upload before it is sent
  // Counted as well, because a proxy may leave the size out.
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) { // stay connected, to send the error
    check(size += chunk.length);
    chunks.push(chunk);
  }
  if (!size) throw new HttpError(400, 'Nothing was sent.');
  return Buffer.concat(chunks);
}
async function readJson(req) {
  const body = await readBody(req, 1024);
  try { return JSON.parse(body) ?? {}; } catch { throw new HttpError(400, 'Invalid JSON.'); }
}

const newKey = () => randomBytes(16).toString('hex');
// The key in a browser source URL or shareable link: 8 characters, leaving out the look-alikes 0/o and 1/l.
const shortKey = () => Array.from(randomBytes(8), (b) => 'abcdefghijkmnpqrstuvwxyz23456789'[b % 32]).join('');
const KEY = '(?:[a-z2-9]{8}|[0-9a-f]{32})'; // 32: keys made by earlier versions
// URLs made by earlier versions have the channel ID before the key.
const OVERLAY_URL = new RegExp(`^/o/(?:([0-9a-f]{32})/(?=${KEY}(?:/|$)))?(${KEY})(/events|/ready|/image/([0-9a-f]{32}))?$`);
const MOD_URL = new RegExp(`^/mod/(?:([0-9a-f]{32})/)?(${KEY})$`);
const MOD_COOKIE = new RegExp(`(?:^|; )mod=([0-9a-f]{32})\\.(${KEY})\\.([0-9a-f]{32})(?:;|$)`);
const EVENTS = { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' };
const sendEvent = (res, data) => res.write(`data: ${JSON.stringify(data)}\n\n`);
// An EventSource can't see an error status, so a dead link is reported in the stream.
const revoke = (res) => { sendEvent(res, { revoked: true }); res.end(); };
const sessionToken = (req) => /(?:^|; )session=([0-9a-f]{32})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1];

// shortcut: live connections are held in one process, add shared pub/sub before running several instances.
export function createApp(dataDir, config) {
  mkdirSync(dataDir, { recursive: true });
  const secure = config.publicUrl.startsWith('https:') ? '; Secure' : '';
  // Lax, not Strict: Strict would drop the cookie when arriving from Twitch or a shared link.
  const cookie = (value, path, ms) =>
    `${value}; HttpOnly; SameSite=Lax; Path=${path}; Max-Age=${ms / 1000}${secure}`;
  const channels = new Map(); // id -> open pages, and the image an overlay has finished loading
  const path = (...parts) => join(dataDir, ...parts);

  const auth = createAuth(path('sessions.json'), config, (id, key) => kick(id, (who) => who.session === key));
  const getSession = (req) => auth.get(sessionToken(req));

  function load(id) {
    try { return { ...EMPTY, ...JSON.parse(readFileSync(path(id, 'state.json'))) }; }
    catch (e) { if (e.code === 'ENOENT') return EMPTY; throw e; }
  }
  // Whose key this is. shortcut: reads every channel, index the keys if there are ever many.
  const owner = (field, key) => readdirSync(dataDir, { withFileTypes: true })
    .find((entry) => entry.isDirectory() && load(entry.name)[field] === key)?.name;
  function save(id, state) {
    mkdirSync(path(id), { recursive: true });
    writeJson(path(id, 'state.json'), state);
    push(id);
  }

  // Loads an image into the preview, hidden, and drops the oldest ones.
  function addImage(id, state, image) {
    const images = [image, ...state.images];
    save(id, { ...state, images: images.slice(0, KEEP_IMAGES), current: image.id, ...HIDDEN });
    for (const old of images.slice(KEEP_IMAGES)) rmSync(path(id, old.id), { force: true });
  }

  function push(id, { overlays = true } = {}) {
    const channel = channels.get(id);
    if (!channel) return;
    const { images, pending, current, showAt, hideAt, overlayKey, modKey, modPaused, modApproval } = load(id);
    const live = { now: Date.now(), current, showAt, hideAt };
    if (overlays) for (const res of channel.overlays) sendEvent(res, live);
    const control = {
      ...live, images: images.map((i) => i.id), fromMods: images.filter((i) => i.fromMod).map((i) => i.id),
      pending: pending.map((i) => i.id), modApproval,
      overlays: channel.overlays.size, ready: current !== null && channel.ready === current,
    };
    const visitors = [...channel.controls.values()].map((who) => who.visitor).filter(Boolean);
    const owner = { ...control, id, overlayKey, modKey, modPaused, people: new Set(visitors).size };
    for (const [res, who] of channel.controls) sendEvent(res, who.visitor ? control : { ...owner, login: who.login });
  }

  // who is { visitor } for a browser using the shareable link, or the owner's session.
  function watch(id, kind, res, who) {
    res.writeHead(200, EVENTS);
    if (!channels.has(id)) channels.set(id, { overlays: new Set(), controls: new Map(), ready: null });
    const channel = channels.get(id);
    if (kind === 'overlays') channel.overlays.add(res);
    else channel.controls.set(res, who);
    push(id);
    // Stops proxies closing an idle stream. A stalled page can stay open after it is ended, and writing then would crash.
    const ping = setInterval(() => { if (!res.writableEnded) res.write(':\n\n'); }, 25_000);
    res.on('close', () => {
      clearInterval(ping);
      channel[kind].delete(res);
      if (!channel.overlays.size) channel.ready = null;
      if (!channel.overlays.size && !channel.controls.size) channels.delete(id);
      else push(id, { overlays: false });
    });
  }

  function removeExpired() {
    try { auth.removeExpired(); } catch (e) { console.error('Could not clean up logins:', e); }
    for (const entry of readdirSync(dataDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const id = entry.name;
      try {
        const state = load(id);
        const fresh = (i) => Date.now() - i.uploadedAt < KEEP_MS;
        const [images, pending] = [state.images.filter(fresh), state.pending.filter(fresh)];
        if (images.length !== state.images.length || pending.length !== state.pending.length) {
          const kept = images.some((i) => i.id === state.current);
          save(id, { ...state, images, pending, ...(kept ? {} : { current: null, ...HIDDEN }) });
        }
        // Delete by what is on disk, so an image left behind by a crash goes too.
        const keep = new Set(['state.json', ...[...images, ...pending].map((i) => i.id)]);
        for (const name of readdirSync(path(id))) if (!keep.has(name)) rmSync(path(id, name), { force: true });
      } catch (e) { console.error(`Could not clean up ${id}:`, e); }
    }
  }
  removeExpired();
  setInterval(removeExpired, 60_000).unref();
  auth.check();
  setInterval(auth.check, 60 * 60_000).unref();

  // The cookie holds the channel, the link's key and a random visitor ID.
  function modAccess(req) {
    const [, id, key, visitor] = MOD_COOKIE.exec(req.headers.cookie ?? '') ?? [];
    const state = id && load(id);
    return state?.modKey === key && key ? { id, visitor, paused: state.modPaused } : null;
  }
  function kick(id, matches) {
    const controls = channels.get(id)?.controls;
    for (const [page, who] of controls ?? []) {
      if (!matches(who)) continue;
      controls.delete(page);
      revoke(page);
    }
  }
  const kickMods = (id) => kick(id, (who) => who.visitor);

  async function handle(req, res) {
    const url = req.url.split('?')[0];
    // People using the shareable link call the same API under /mod, where their cookie applies.
    const asMod = url.startsWith('/mod/api/');
    const route = `${req.method} ${asMod ? url.slice(4) : url}`;
    // Call after reading the body: access may be withdrawn while a slow request arrives.
    const authorize = () => {
      if (!asMod) {
        const session = getSession(req);
        if (!session) throw new HttpError(401, 'Log in again to continue.');
        return session.id;
      }
      const access = modAccess(req);
      if (!access) throw new HttpError(401, 'This link no longer works.');
      if (access.paused) throw new HttpError(403, 'This link is paused.');
      return access.id;
    };
    // Hiding stays allowed, so a mod can still take something off the stream.
    const refuseIfApproving = (state) => {
      if (asMod && state.modApproval) throw new HttpError(403, 'Only the streamer can choose what to show.');
    };
    const send = (status, type, body, headers) =>
      res.writeHead(status, { 'content-type': type, 'cache-control': 'no-cache', ...headers }).end(body);
    const done = () => res.writeHead(204).end();
    const redirect = (location, ...cookies) => res.writeHead(302, { location, 'set-cookie': cookies }).end();

    if (req.method === 'GET' && Object.hasOwn(PAGES, url)) {
      if (url !== '/') return send(200, PAGES[url][1], page(PAGES[url][0]));
      const session = getSession(req);
      if (!session) return send(200, PAGES['/'][1], page('login.html'));
      auth.extend(session.key);
      return send(200, PAGES['/'][1], page('index.html'), { 'set-cookie': cookie(`session=${sessionToken(req)}`, '/', SESSION_MS) });
    }

    if (route === 'GET /auth/login') {
      const state = newKey();
      const switchAccount = req.url.endsWith('?switch'); // makes Twitch ask, instead of reusing the last account
      return redirect(auth.loginUrl(state, switchAccount), cookie(`login=${state}`, '/auth', 10 * 60 * 1000));
    }
    if (route === 'GET /auth/callback') {
      const query = new URLSearchParams(req.url.split('?')[1]);
      const [, state] = /(?:^|; )login=([0-9a-f]{32})(?:;|$)/.exec(req.headers.cookie ?? '') ?? [];
      const forget = cookie('login=', '/auth', 0);
      // The state proves this login was started in this browser.
      if (!state || query.get('state') !== state) return redirect('/?error=failed', forget);
      if (!query.get('code')) return redirect('/?error=cancelled', forget);
      let token;
      try { token = await auth.login(query.get('code')); } catch (e) {
        console.error('Twitch login failed:', e.message);
        return redirect('/?error=failed', forget);
      }
      if (!token) return redirect('/?error=not-allowed', forget);
      return redirect('/', forget, cookie(`session=${token}`, '/', SESSION_MS));
    }

    if (req.method === 'GET' && (url === '/mod' || url.startsWith('/mod/')) && !asMod) {
      const access = modAccess(req);
      const [, named, key] = MOD_URL.exec(url) ?? [];
      const id = named ?? (key && owner('modKey', key));
      if (id && load(id).modKey === key) {
        // Redirect so the key doesn't stay in the address bar.
        return redirect('/mod', cookie(`mod=${id}.${key}.${access?.visitor ?? newKey()}`, '/mod', 365 * 24 * 60 * 60 * 1000));
      }
      if (url === '/mod' && access) return send(200, PAGES['/'][1], page(access.paused ? 'paused.html' : 'index.html'));
      return send(403, PAGES['/'][1], page('expired.html'));
    }

    const sendImage = (id, imageId, { withPending = false } = {}) => {
      const { images, pending } = load(id);
      const image = [...images, ...(withPending ? pending : [])].find((i) => i.id === imageId);
      if (!image) throw new HttpError(404, 'That image has been deleted.');
      return send(200, image.type, readFileSync(path(id, imageId)), { 'cache-control': 'private, max-age=86400, immutable' });
    };

    const [, named, key, rest, imageId] = OVERLAY_URL.exec(url) ?? [];
    const id = named ?? (key && owner('overlayKey', key));
    const valid = id && load(id).overlayKey === key;
    if (key && req.method === 'GET') {
      // Served for a dead URL too: it stays blank, where an error page would show up on stream.
      if (!rest) return send(200, 'text/html; charset=utf-8', page('overlay.html'));
      if (rest === '/events') {
        if (valid) return watch(id, 'overlays', res);
        res.writeHead(200, EVENTS);
        return revoke(res);
      }
      if (valid && imageId) return sendImage(id, imageId);
    }
    if (valid && req.method === 'POST' && rest === '/ready') {
      const { image } = await readJson(req);
      const channel = channels.get(id);
      if (channel?.overlays.size && image === load(id).current && image !== channel.ready) {
        channel.ready = image;
        push(id, { overlays: false });
      }
      return done();
    }

    if (route === 'GET /api/events') {
      const session = !asMod && getSession(req);
      if (session) {
        const state = load(session.id);
        if (!state.overlayKey) save(session.id, { ...state, overlayKey: shortKey() });
        return watch(session.id, 'controls', res, { session: session.key, login: session.login });
      }
      const access = asMod && modAccess(req);
      if (access && !access.paused) return watch(access.id, 'controls', res, { visitor: access.visitor });
      res.writeHead(200, EVENTS);
      return revoke(res);
    }
    if (route === 'POST /api/logout' && !asMod) {
      const session = getSession(req);
      if (session) auth.end(session.key);
      return res.writeHead(204, { 'set-cookie': cookie('session=', '/', 0) }).end();
    }
    const [, wanted] = /^GET \/api\/image\/([0-9a-f]{32})$/.exec(route) ?? [];
    if (wanted) return sendImage(authorize(), wanted, { withPending: true });
    const [, unwanted] = /^DELETE \/api\/image\/([0-9a-f]{32})$/.exec(route) ?? [];
    if (unwanted && !asMod) {
      const channel = authorize();
      const state = load(channel);
      if (!state.images.some((i) => i.id === unwanted)) throw new HttpError(404, 'That image has been deleted.');
      // Deleting the loaded image also takes it off the stream.
      save(channel, { ...state, images: state.images.filter((i) => i.id !== unwanted), ...(state.current === unwanted ? { current: null, ...HIDDEN } : {}) });
      rmSync(path(channel, unwanted), { force: true });
      return done();
    }
    if (route === 'PUT /api/overlay-link' && !asMod) {
      const id = authorize();
      const channel = channels.get(id);
      for (const page of channel?.overlays ?? []) revoke(page);
      channel?.overlays.clear();
      if (channel) channel.ready = null;
      save(id, { ...load(id), overlayKey: shortKey() });
      return done();
    }
    if (route === 'PUT /api/mod-link' && !asMod) {
      const id = authorize();
      kickMods(id);
      save(id, { ...load(id), modKey: shortKey() });
      return done();
    }
    if (route === 'PUT /api/mod-paused' && !asMod) {
      const { paused } = await readJson(req);
      const id = authorize();
      if (typeof paused !== 'boolean') throw new HttpError(400, 'Say whether to pause the link.');
      if (paused) kickMods(id);
      save(id, { ...load(id), modPaused: paused });
      return done();
    }
    if (route === 'PUT /api/mod-approval' && !asMod) {
      const { approval } = await readJson(req);
      const id = authorize();
      if (typeof approval !== 'boolean') throw new HttpError(400, 'Say whether images need approval.');
      save(id, { ...load(id), modApproval: approval });
      return done();
    }
    if (route === 'PUT /api/suggestion' && !asMod) {
      const { image: wantedId, approve } = await readJson(req);
      const id = authorize();
      if (typeof approve !== 'boolean') throw new HttpError(400, 'Say whether to approve the image.');
      const state = load(id);
      const image = state.pending.find((i) => i.id === wantedId);
      if (!image) throw new HttpError(404, 'That image is no longer waiting.');
      const rest = { ...state, pending: state.pending.filter((i) => i !== image) };
      if (approve) addImage(id, rest, image);
      else {
        save(id, rest);
        rmSync(path(id, image.id), { force: true });
      }
      return done();
    }
    if (route === 'PUT /api/image') {
      const channel = authorize();
      const body = await readBody(req, MAX_IMAGE);
      authorize(); // the link may have been replaced during a slow upload
      const image = { id: newKey(), type: imageType(body), uploadedAt: Date.now(), fromMod: asMod };
      const state = load(channel);
      const waits = asMod && state.modApproval;
      if (waits && state.pending.length >= MAX_PENDING) {
        throw new HttpError(409, `${MAX_PENDING} images are already waiting. Try again later.`);
      }
      mkdirSync(path(channel), { recursive: true });
      writeFileSync(path(channel, image.id), body, { flush: true });
      if (waits) save(channel, { ...state, pending: [...state.pending, image] });
      else addImage(channel, state, image);
      return send(200, 'application/json', JSON.stringify({ id: image.id, waits }));
    }
    if (route === 'PUT /api/current') {
      const { image } = await readJson(req);
      const channel = authorize();
      const state = load(channel);
      refuseIfApproving(state);
      if (!state.images.some((i) => i.id === image)) throw new HttpError(404, 'That image has been deleted.');
      if (image !== state.current) save(channel, { ...state, current: image, ...HIDDEN });
      return done();
    }
    if (route === 'PUT /api/show') {
      const { image, durationMs = null } = await readJson(req);
      const channel = authorize();
      if (durationMs !== null && !(Number.isSafeInteger(durationMs) && durationMs > 0)) {
        throw new HttpError(400, 'Duration must be more than zero.');
      }
      const state = load(channel);
      refuseIfApproving(state);
      // Someone else may have loaded a different image since this page was drawn.
      if (!image || image !== state.current) throw new HttpError(409, 'The image just changed. Check it, then try again.');
      const showAt = Date.now();
      save(channel, { ...state, showAt, hideAt: durationMs === null ? null : showAt + durationMs });
      return done();
    }
    if (route === 'DELETE /api/show') {
      const channel = authorize();
      const state = load(channel);
      if (state.showAt !== null) save(channel, { ...state, ...HIDDEN });
      return done();
    }
    throw new HttpError(404, 'Not found.');
  }

  return createServer(async (req, res) => {
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('x-frame-options', 'DENY');
    try {
      await handle(req, res);
    } catch (e) {
      if (req.destroyed && !req.complete) return; // they cancelled the upload or lost their connection
      if (!e.status) console.error(e);
      if (res.headersSent) return res.destroy();
      res.writeHead(e.status ?? 500, { 'content-type': 'application/json' })
        .end(JSON.stringify({ error: e.status ? e.message : 'Something went wrong on the server.' }));
    }
  });
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  const { PUBLIC_URL, TWITCH_CLIENT_ID, TWITCH_CLIENT_SECRET, ALLOWED_USERS } = process.env;
  const missing = Object.entries({ PUBLIC_URL, TWITCH_CLIENT_ID, TWITCH_CLIENT_SECRET, ALLOWED_USERS })
    .filter(([, value]) => !value?.trim()).map(([name]) => name);
  if (missing.length) {
    console.error(`Missing settings: ${missing.join(', ')}. See README.md.`);
    process.exit(1);
  }
  const config = {
    publicUrl: new URL(PUBLIC_URL).origin,
    clientId: TWITCH_CLIENT_ID.trim(),
    clientSecret: TWITCH_CLIENT_SECRET.trim(),
    allowedUsers: ALLOWED_USERS.toLowerCase().split(',').map((name) => name.trim()).filter(Boolean),
  };
  const port = Number(process.env.PORT ?? 4455);
  const host = process.env.HOST ?? '127.0.0.1';
  createApp(process.env.DATA_DIR ?? join(import.meta.dirname, 'data'), config)
    .listen(port, host, () => console.log(`Listening on ${host}:${port}. Open ${config.publicUrl}`));
}
