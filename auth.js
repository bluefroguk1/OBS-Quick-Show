import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { writeJson } from './write-json.js';

const DAY = 24 * 60 * 60 * 1000;
export const SESSION_MS = 90 * DAY;
const hash = (text) => createHash('sha256').update(text).digest('hex');
// The channel comes from the Twitch account, so its links survive logging out and work on every device.
const channelOf = (userId) => hash(`twitch:${userId}`).slice(0, 32);

// Twitch login and the sessions it creates. onEnd(channel, key) is called when a session ends.
// allowedUsers holds lowercase Twitch usernames. Anyone can have a Twitch account, so login alone keeps nobody out.
export function createAuth(file, { publicUrl, clientId, clientSecret, allowedUsers, twitchUrl = 'https://id.twitch.tv' }, onEnd) {
  const redirectUri = `${publicUrl}/auth/callback`;

  // Hashed session token -> { userId, login, access, refresh, expires }. Hashed so the file can't be used to log in here.
  let sessions = {};
  try { sessions = JSON.parse(readFileSync(file)); } catch (e) {
    if (e instanceof SyntaxError) console.error('The saved logins are damaged, so everyone needs to log in again.');
    else if (e.code !== 'ENOENT') throw e;
  }
  const save = () => writeJson(file, sessions);

  async function twitch(path, options) {
    const res = await fetch(twitchUrl + path, { ...options, signal: AbortSignal.timeout(10_000) });
    const data = await res.json().catch(() => ({}));
    if (res.ok) return data;
    throw Object.assign(new Error(`${path} answered ${res.status} ${data.message ?? ''}`), { answer: res.status, reason: data.message });
  }
  async function getTokens(grant) {
    const body = new URLSearchParams({ client_id: clientId, client_secret: clientSecret, ...grant });
    const tokens = await twitch('/oauth2/token', { method: 'POST', body });
    return { access: tokens.access_token, refresh: tokens.refresh_token };
  }
  async function getUser(access) {
    const user = await twitch('/oauth2/validate', { headers: { authorization: `OAuth ${access}` } });
    if (user.client_id !== clientId || !user.user_id || !user.login) throw new Error('unexpected account details');
    return { userId: user.user_id, login: user.login.toLowerCase() };
  }

  function end(key) {
    if (!Object.hasOwn(sessions, key)) return;
    const { userId } = sessions[key];
    delete sessions[key];
    onEnd(channelOf(userId), key); // before saving, so a full disk can't leave the pages open
    save();
  }

  async function checkOne(key, session) {
    let user;
    try { user = await getUser(session.access); } catch (e) {
      if (e.answer !== 401) throw e;
      try { Object.assign(session, await getTokens({ grant_type: 'refresh_token', refresh_token: session.refresh })); } catch (e) {
        // Other refusals mean our own settings are wrong, which is no reason to log anyone out.
        if (e.reason?.toLowerCase() !== 'invalid refresh token') throw e;
        return end(key);
      }
      save(); // the old refresh token may not work again
      user = await getUser(session.access);
    }
    Object.assign(session, user);
    if (!allowedUsers.includes(user.login)) return end(key); // they renamed their account
    save();
  }

  return {
    get(token) {
      const key = token && hash(token);
      const session = key && Object.hasOwn(sessions, key) ? sessions[key] : null;
      if (!session || session.expires < Date.now() || !allowedUsers.includes(session.login)) return null;
      return { key, id: channelOf(session.userId), login: session.login };
    },
    end,
    // Regular visitors stay logged in. Saved at most once a day.
    extend(key) {
      if (sessions[key].expires - Date.now() > SESSION_MS - DAY) return;
      sessions[key].expires = Date.now() + SESSION_MS;
      save();
    },
    loginUrl(state, switchAccount) {
      const query = new URLSearchParams({
        client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: 'openid', state,
        force_verify: String(switchAccount),
      });
      return `${twitchUrl}/oauth2/authorize?${query}`;
    },
    // Resolves to a session token, or null if the account isn't allowed.
    async login(code) {
      const tokens = await getTokens({ grant_type: 'authorization_code', code, redirect_uri: redirectUri });
      const user = await getUser(tokens.access);
      if (!allowedUsers.includes(user.login)) return null;
      const token = randomBytes(16).toString('hex');
      sessions[hash(token)] = { ...user, ...tokens, expires: Date.now() + SESSION_MS };
      save();
      return token;
    },
    // Twitch requires apps to check logins at startup and hourly, and to log out anyone who has disconnected the app.
    async check() {
      for (const [key, session] of Object.entries(sessions)) {
        try { await checkOne(key, session); } catch (e) {
          console.error('Could not finish checking a Twitch login, will try again in an hour:', e.message);
        }
      }
    },
    removeExpired() {
      const live = Object.entries(sessions).filter(([, s]) => s.expires > Date.now());
      if (live.length === Object.keys(sessions).length) return;
      sessions = Object.fromEntries(live);
      save();
    },
  };
}
