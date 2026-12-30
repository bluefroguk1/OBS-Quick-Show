# OBS Quick Show

Show an image on your stream in seconds, from your phone or PC.

Add one Browser source to OBS, once. Then load an image and tap **10s**, **30s**, **1m** or **Show** to fade it in.

- Click, drop or paste an image (PNG, JPEG, GIF or WebP, up to 10 MB)
- Pick a time while it's loading, and it shows as soon as it's ready
- Reshow any of the last five images
- Images are deleted after 24 hours, or straight away with the X in the history
- Only the Twitch accounts you allow can log in
- Share a link so mods can add, show and hide images, with your approval if you want
- Add it to your phone's Home Screen

## Host it on a Raspberry Pi

You need a 64-bit Raspberry Pi OS with [Docker](https://docs.docker.com/engine/install/), and an HTTPS address for the app. These steps use a Cloudflare Tunnel, which needs a domain on Cloudflare but no open ports on your router.

### 1. Create the Twitch app

1. In the [Twitch developer console](https://dev.twitch.tv/console/apps), register an application. Your account needs two-factor authentication.
2. Set the OAuth Redirect URL to your address followed by `/auth/callback`, for example `https://show.example.com/auth/callback`.
3. Choose the **Confidential** client type if asked.
4. Note the client ID, then create a client secret.

### 2. Create the tunnel

1. In the [Cloudflare dashboard](https://dash.cloudflare.com/?to=/:account/tunnels), create a tunnel and choose Docker. Copy the long text after `--token` in the command it shows.
2. Add a published application route for your address, with the service URL `http://app:4455`.

### 3. Start it

```bash
git clone https://github.com/bluefroguk1/OBS-Quick-Show.git
cd OBS-Quick-Show
cp .env.example .env
nano .env
docker compose --profile tunnel up -d --build
```

Open your address, log in, then open Settings and drag **Drag into OBS** onto OBS. It adds the source at 1920 × 1080. You can also paste the URL into a new Browser source and set that size yourself.

If you already have a reverse proxy on the Pi, leave out `--profile tunnel` and point the proxy at `http://127.0.0.1:4455`. Turn off response buffering for it.

### Update

```bash
git pull
docker compose --profile tunnel up -d --build
```

Your links, logins and images are kept.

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

- Logging in gives the app no access to your channel. To log out everywhere, disconnect the app in your Twitch settings. This can take up to an hour.
- Your Browser source URL only changes if you regenerate it or change `PUBLIC_URL`.
- With approval on, mods can only suggest images and hide the one showing. Up to five can wait. An approved image stays hidden until you show it.
- The chime for new suggestions is off by default. With approval on, you can turn it on in Settings on each device.
- Hidden data such as location is removed from photos, but not from animated images.
