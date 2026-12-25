import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const MAX_IMAGE = 10 * 1024 * 1024;
const KEEP_IMAGES = 5;
const KEEP_MS = 24 * 60 * 60 * 1000;
const SESSION_MS = 90 * 24 * 60 * 60 * 1000;
const EMPTY = { images: [], current: null, showAt: null, hideAt: null, overlayKey: null, modKey: null, modPaused: false };
const HIDDEN = { showAt: null, hideAt: null };
const PAGES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/live.js': ['live.js', 'text/javascript; charset=utf-8'],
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
  // Node's HTTP parser enforces the declared length, so checking it bounds the read.
  const length = Number(req.headers['content-length']);
  if (!length) throw new HttpError(400, 'Nothing was sent.');
  if (length > max) throw new HttpError(413, `Too large. The limit is ${max / 1024 / 1024} MB.`);
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}
async function readJson(req) {
  const body = await readBody(req, 1024);
  try { return JSON.parse(body) ?? {}; } catch { throw new HttpError(400, 'Invalid JSON.'); }
}

const newKey = () => randomBytes(16).toString('hex');
const EVENTS = { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' };
const sendEvent = (res, data) => res.write(`data: ${JSON.stringify(data)}\n\n`);
// An EventSource can't see an error status, so a dead link is reported in the stream.
const revoke = (res) => { sendEvent(res, { revoked: true }); res.end(); };
const sessionToken = (req) => /(?:^|; )session=([0-9a-f]{32})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1];
const hash = (text) => createHash('sha256').update(text).digest('hex');

// shortcut: live connections are held in one process, add shared pub/sub before running several instances.
// allowedUsers holds lowercase Twitch usernames. Anyone can have a Twitch account, so login alone keeps nobody out.
export function createApp(dataDir, { publicUrl, clientId, clientSecret, allowedUsers, twitchUrl = 'https://id.twitch.tv' }) {
  mkdirSync(dataDir, { recursive: true });
  const redirectUri = `${publicUrl}/auth/callback`;
  const secure = publicUrl.startsWith('https:') ? '; Secure' : '';
  // Lax, not Strict: Strict would drop the cookie when arriving from Twitch or a shared link.
  const cookie = (value, path, ms) =>
    `${value}; HttpOnly; SameSite=Lax; Path=${path}; Max-Age=${ms / 1000}${secure}`;
  const channels = new Map(); // id -> open pages, and the image an overlay has finished loading
  const path = (...parts) => join(dataDir, ...parts);

  // Hashed session token -> { userId, login, expires }. Only hashes are stored, so the file can't be used to log in.
  const sessionsFile = path('sessions.json');
  let sessions = {};
  try { sessions = JSON.parse(readFileSync(sessionsFile)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  function saveSessions() {
    writeFileSync(`${sessionsFile}.tmp`, JSON.stringify(sessions));
    renameSync(`${sessionsFile}.tmp`, sessionsFile);
  }
  function getSession(req) {
    const token = sessionToken(req);
    const key = token && hash(token);
    const session = key && Object.hasOwn(sessions, key) ? sessions[key] : null;
    if (!session || session.expires < Date.now() || !allowedUsers.includes(session.login)) return null;
    // The channel comes from the Twitch account, so its links survive logging out and work on every device.
    return { ...session, key, token, id: hash(`twitch:${session.userId}`).slice(0, 32) };
  }

  async function twitchUser(code) {
    const get = async (path, options) => {
      const res = await fetch(twitchUrl + path, { ...options, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`${path} answered ${res.status}`);
      return res.json();
    };
    const { access_token: token } = await get('/oauth2/token', {
      method: 'POST',
      body: new URLSearchParams({
        client_id: clientId, client_secret: clientSecret, code, grant_type: 'authorization_code', redirect_uri: redirectUri,
      }),
    });
    // The token is only used to learn who logged in, then forgotten.
    const user = await get('/oauth2/validate', { headers: { authorization: `OAuth ${token}` } });
    if (user.client_id !== clientId || !user.user_id || !user.login) throw new Error('unexpected account details');
    return { userId: user.user_id, login: user.login.toLowerCase() };
  }

  function load(id) {
    try { return { ...EMPTY, ...JSON.parse(readFileSync(path(id, 'state.json'))) }; }
    catch (e) { if (e.code === 'ENOENT') return EMPTY; throw e; }
  }
  function save(id, state) {
    mkdirSync(path(id), { recursive: true });
    writeFileSync(path(id, 'state.tmp'), JSON.stringify(state));
    renameSync(path(id, 'state.tmp'), path(id, 'state.json'));
    push(id);
  }

  function push(id, { overlays = true } = {}) {
    const channel = channels.get(id);
    if (!channel) return;
    const { images, current, showAt, hideAt, overlayKey, modKey, modPaused } = load(id);
    const live = { now: Date.now(), current, showAt, hideAt };
    if (overlays) for (const res of channel.overlays) sendEvent(res, live);
    const control = {
      ...live, images: images.map((i) => i.id),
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
    const ping = setInterval(() => res.write(':\n\n'), 25_000); // stops proxies closing an idle stream
    res.on('close', () => {
      clearInterval(ping);
      channel[kind].delete(res);
      if (!channel.overlays.size) channel.ready = null;
      if (!channel.overlays.size && !channel.controls.size) channels.delete(id);
      else push(id, { overlays: false });
    });
  }

  function removeExpired() {
    const live = Object.entries(sessions).filter(([, s]) => s.expires > Date.now());
    if (live.length !== Object.keys(sessions).length) {
      sessions = Object.fromEntries(live);
      saveSessions();
    }
    for (const entry of readdirSync(dataDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const id = entry.name;
      try {
        const state = load(id);
        const images = state.images.filter((i) => Date.now() - i.uploadedAt < KEEP_MS);
        if (images.length === state.images.length) continue;
        for (const i of state.images) if (!images.includes(i)) rmSync(path(id, i.id), { force: true });
        const kept = images.some((i) => i.id === state.current);
        save(id, kept ? { ...state, images } : { ...state, images, current: null, ...HIDDEN });
      } catch (e) { console.error(`Could not clean up ${id}:`, e); }
    }
  }
  removeExpired();
  setInterval(removeExpired, 60_000).unref();


  // The cookie holds the channel, the link's key and a random visitor ID.
  function modAccess(req) {
    const [, id, key, visitor] = /(?:^|; )mod=([0-9a-f]{32})\.([0-9a-f]{32})\.([0-9a-f]{32})(?:;|$)/.exec(req.headers.cookie ?? '') ?? [];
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
    const send = (status, type, body, headers) =>
      res.writeHead(status, { 'content-type': type, 'cache-control': 'no-cache', ...headers }).end(body);
    const done = () => res.writeHead(204).end();
    const redirect = (location, ...cookies) => res.writeHead(302, { location, 'set-cookie': cookies }).end();

    if (req.method === 'GET' && Object.hasOwn(PAGES, url)) {
      if (url !== '/') return send(200, PAGES[url][1], page(PAGES[url][0]));
      const session = getSession(req);
      if (!session) return send(200, PAGES['/'][1], page('login.html'));
      // Regular visitors stay logged in: extend the session, at most once a day.
      if (session.expires - Date.now() < SESSION_MS - 24 * 60 * 60 * 1000) {
        sessions[session.key].expires = Date.now() + SESSION_MS;
        saveSessions();
      }
      return send(200, PAGES['/'][1], page('index.html'), { 'set-cookie': cookie(`session=${session.token}`, '/', SESSION_MS) });
    }

    if (route === 'GET /auth/login') {
      const state = newKey();
      const query = new URLSearchParams({
        client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: 'openid', state,
        force_verify: String(req.url.endsWith('?switch')), // lets people pick a different account
      });
      return redirect(`${twitchUrl}/oauth2/authorize?${query}`, cookie(`login=${state}`, '/auth', 10 * 60 * 1000));
    }
    if (route === 'GET /auth/callback') {
      const query = new URLSearchParams(req.url.split('?')[1]);
      const [, state] = /(?:^|; )login=([0-9a-f]{32})(?:;|$)/.exec(req.headers.cookie ?? '') ?? [];
      const forget = cookie('login=', '/auth', 0);
      // The state proves this login was started in this browser.
      if (!state || query.get('state') !== state) return redirect('/?error=failed', forget);
      if (!query.get('code')) return redirect('/?error=cancelled', forget);
      let user;
      try { user = await twitchUser(query.get('code')); } catch (e) {
        console.error('Twitch login failed:', e.message);
        return redirect('/?error=failed', forget);
      }
      if (!allowedUsers.includes(user.login)) return redirect('/?error=not-allowed', forget);
      const token = newKey();
      sessions[hash(token)] = { ...user, expires: Date.now() + SESSION_MS };
      saveSessions();
      return redirect('/', forget, cookie(`session=${token}`, '/', SESSION_MS));
    }

    if (req.method === 'GET' && (url === '/mod' || url.startsWith('/mod/')) && !asMod) {
      const access = modAccess(req);
      const [, id, key] = /^\/mod\/([0-9a-f]{32})\/([0-9a-f]{32})$/.exec(url) ?? [];
      if (id && load(id).modKey === key) {
        // Redirect so the key doesn't stay in the address bar.
        return redirect('/mod', cookie(`mod=${id}.${key}.${access?.visitor ?? newKey()}`, '/mod', 365 * 24 * 60 * 60 * 1000));
      }
      if (url === '/mod' && access) return send(200, PAGES['/'][1], page(access.paused ? 'paused.html' : 'index.html'));
      return send(403, PAGES['/'][1], page('expired.html'));
    }

    const sendImage = (id, imageId) => {
      const image = load(id).images.find((i) => i.id === imageId);
      if (!image) throw new HttpError(404, 'That image has been deleted.');
      return send(200, image.type, readFileSync(path(id, imageId)), { 'cache-control': 'private, max-age=86400, immutable' });
    };

    const [, id, key, rest, imageId] = /^\/o\/([0-9a-f]{32})\/([0-9a-f]{32})(\/events|\/ready|\/image\/([0-9a-f]{32}))?$/.exec(url) ?? [];
    const valid = id && load(id).overlayKey === key;
    if (id && req.method === 'GET') {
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
        if (!state.overlayKey) save(session.id, { ...state, overlayKey: newKey() });
        return watch(session.id, 'controls', res, { session: session.key, login: session.login });
      }
      const access = asMod && modAccess(req);
      if (access && !access.paused) return watch(access.id, 'controls', res, { visitor: access.visitor });
      res.writeHead(200, EVENTS);
      return revoke(res);
    }
    if (route === 'POST /api/logout' && !asMod) {
      const session = getSession(req);
      if (session) {
        delete sessions[session.key];
        saveSessions();
        kick(session.id, (who) => who.session === session.key);
      }
      return res.writeHead(204, { 'set-cookie': cookie('session=', '/', 0) }).end();
    }
    const [, wanted] = /^GET \/api\/image\/([0-9a-f]{32})$/.exec(route) ?? [];
    if (wanted) return sendImage(authorize(), wanted);
    if (route === 'PUT /api/overlay-link' && !asMod) {
      const id = authorize();
      const channel = channels.get(id);
      for (const page of channel?.overlays ?? []) revoke(page);
      channel?.overlays.clear();
      if (channel) channel.ready = null;
      save(id, { ...load(id), overlayKey: newKey() });
      return done();
    }
    if (route === 'PUT /api/mod-link' && !asMod) {
      const id = authorize();
      kickMods(id);
      save(id, { ...load(id), modKey: newKey() });
      return done();
    }
    if (route === 'PUT /api/mod-paused' && !asMod) {
      const id = authorize();
      const { paused } = await readJson(req);
      if (typeof paused !== 'boolean') throw new HttpError(400, 'Say whether to pause the link.');
      if (paused) kickMods(id);
      save(id, { ...load(id), modPaused: paused });
      return done();
    }
    if (route === 'PUT /api/image') {
      const channel = authorize();
      const body = await readBody(req, MAX_IMAGE);
      authorize(); // the link may have been replaced during a slow upload
      const image = { id: newKey(), type: imageType(body), uploadedAt: Date.now() };
      mkdirSync(path(channel), { recursive: true });
      writeFileSync(path(channel, image.id), body);
      const state = load(channel);
      const images = [image, ...state.images];
      save(channel, { ...state, images: images.slice(0, KEEP_IMAGES), current: image.id, ...HIDDEN });
      for (const old of images.slice(KEEP_IMAGES)) rmSync(path(channel, old.id), { force: true });
      return send(200, 'application/json', JSON.stringify({ id: image.id }));
    }
    if (route === 'PUT /api/current') {
      const channel = authorize();
      const { image } = await readJson(req);
      const state = load(channel);
      if (!state.images.some((i) => i.id === image)) throw new HttpError(404, 'That image has been deleted.');
      if (image !== state.current) save(channel, { ...state, current: image, ...HIDDEN });
      return done();
    }
    if (route === 'PUT /api/show') {
      const channel = authorize();
      const { image, durationMs = null } = await readJson(req);
      if (durationMs !== null && !(Number.isSafeInteger(durationMs) && durationMs > 0)) {
        throw new HttpError(400, 'Duration must be more than zero.');
      }
      const state = load(channel);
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
      if (!e.status) console.error(e);
      if (res.headersSent) return res.destroy();
      res.writeHead(e.status ?? 500, { 'content-type': 'text/plain; charset=utf-8' })
        .end(e.status ? e.message : 'Something went wrong on the server.');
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
