# OBS Quick Show

Put an image on your stream in seconds, from your phone or PC, without adding a new source in OBS each time.

You add one Browser source to OBS, once. After that, load an image in OBS Quick Show and tap **10s**, **30s**, **1m** or **Show** to fade it in.

- Click, drop or paste an image (PNG, JPEG, GIF or WebP, up to 10 MB), with a Paste button on phones
- Pick a time while an image is still loading, and it shows as soon as it's ready
- Add it to your phone's Home Screen and open it like an app
- Reshow any of the last five images without uploading again
- Images are deleted 24 hours after upload
- Log in with Twitch, limited to the usernames you allow
- Share a link so mods can add, show and hide images, and pause or regenerate it at any time
- Choose to approve images from the shared link before they can be shown
- See which images came from the shared link

## Host it on a Raspberry Pi

You need a 64-bit Raspberry Pi OS with [Docker](https://docs.docker.com/engine/install/), and an HTTPS address for the app. These steps use a Cloudflare Tunnel, which needs a domain on Cloudflare but no open ports on your router.

### 1. Create the Twitch app

1. In the [Twitch developer console](https://dev.twitch.tv/console/apps), register an application. Your account needs two-factor authentication.
2. Set the OAuth Redirect URL to your address followed by `/auth/callback`, for example `https://show.example.com/auth/callback`.
3. Choose the **Confidential** client type if asked.
4. Note the client ID, then create a client secret.

### 2. Create the tunnel

1. In the [Cloudflare dashboard](https://dash.cloudflare.com/?to=/:account/tunnels), create a tunnel and choose Docker. Copy the token from the command it shows, which is the long text after `--token`.
2. Add a published application route for your address, with the service URL `http://app:4455`.

### 3. Start it

```bash
git clone https://github.com/bluefroguk1/OBS-Quick-Show.git
cd OBS-Quick-Show
cp .env.example .env
nano .env
docker compose --profile tunnel up -d --build
```

Open your address, log in, then copy the Browser source URL from Settings into OBS and set the source size to match your canvas.

If you already have a reverse proxy on the Pi, leave out `--profile tunnel` and point the proxy at `http://127.0.0.1:4455`. Turn off response buffering for it.

### Update

```bash
git pull
docker compose --profile tunnel up -d --build
```

Links, logins and images are kept in a Docker volume, so they survive updates and restarts.

### Troubleshooting

```bash
docker compose logs app
```

- **Twitch says the redirect doesn't match:** the redirect URL in the Twitch console must be exactly `PUBLIC_URL` followed by `/auth/callback`.
- **"That Twitch account isn't allowed":** add the username to `ALLOWED_USERS` in `.env`, then run the `up` command again.

## Run it on your computer

Needs Node.js 22.9 or newer. There is nothing to install.

1. Add `http://localhost:4455/auth/callback` as a redirect URL on your Twitch app.
2. Copy `.env.example` to `.env`, set `PUBLIC_URL=http://localhost:4455` and fill in the Twitch settings.
3. Run `npm start` and open http://localhost:4455.

Run the tests with `npm test`.

## Settings

| Name | Needed | What it does |
|---|---|---|
| `PUBLIC_URL` | Yes | The address people open |
| `TWITCH_CLIENT_ID` | Yes | From the Twitch developer console |
| `TWITCH_CLIENT_SECRET` | Yes | From the Twitch developer console |
| `ALLOWED_USERS` | Yes | Twitch usernames allowed to log in, separated by commas |
| `TUNNEL_TOKEN` | Tunnel only | From the Cloudflare dashboard |
| `HOST`, `PORT`, `DATA_DIR` | No | Defaults: `127.0.0.1`, `4455`, `data`. Docker sets its own. |

## Good to know

- Logging in only tells the app who you are. It gets no access to your channel. It checks with Twitch every hour, so disconnecting the app in your Twitch settings logs you out here too.
- Your Browser source URL stays the same when you log out or switch devices. It changes only if you regenerate it or change `PUBLIC_URL`.
- With **Approve images first** on, people using the shared link can only suggest images and hide the one showing. Up to five images can wait. Approving one loads it into your preview, hidden, ready for you to show. The page and its browser tab show how many are waiting. You can also turn on a chime in Settings, separately on each device.
- Photos are re-encoded before upload, which removes hidden data such as location. Animated images are sent unchanged.
