# Streamroom

Private, direct-play MP4 library for a small Linux VM. Node.js 22+; no npm dependencies, database server, or transcoding. TMDB supplies metadata only; video files are your own authorized media. The browser loads artwork directly from TMDB's CDN. Playback progress is saved per verified viewer on the server and synchronized between devices. Anonymous sessions use browser-local progress.

## Install

1. Install Node.js 22 or later, unzip this project, and `cd streamroom`.
2. Mount your dedicated video disk at `/srv/videos`. Ensure that the service user can read the files and traverse directories. Do not format an existing disk with data. For persistent mounts use `/etc/fstab` with the disk filesystem UUID.
3. Copy `.env.example` to `.env` (`cp .env.example .env; chmod 600 .env`). Choose an authentication mode below. The sample configuration uses Cloudflare Access. Existing installations with no `AUTH_MODE` retain Basic Auth.
4. Visit https://www.themoviedb.org/settings/api and obtain the **API Read Access Token** (Bearer token), then set `TMDB_TOKEN` in `.env`. Set `TMDB_LANGUAGE=de-DE` if desired. Without a token, local files still play.
5. `npm start`. Default address is `127.0.0.1:8080`. For Basic Auth or local-only mode, to test from your machine, use `ssh -L 8080:127.0.0.1:8080 USER@VM_IP` and open http://localhost:8080.

## Authentication and Cloudflare Access

### Recommended: Cloudflare Access (no second login)

Create a self-hosted Access application protecting the entire public hostname, with an Allow policy for your viewers. Route that hostname through your Cloudflare Tunnel to `http://127.0.0.1:8080`. In the Access application settings, copy the Application Audience (AUD) tag. Find your team domain in the Zero Trust settings.

Set the following in `.env` (preserve your existing TMDB token and file paths):

```dotenv
HOST=127.0.0.1
AUTH_MODE=cloudflare
CF_ACCESS_TEAM_DOMAIN=your-team.cloudflareaccess.com
CF_ACCESS_AUD=YOUR_APPLICATION_AUDIENCE_TAG
```

No `USERS_JSON` is needed. Cloudflare handles login. Streamroom verifies the signed `Cf-Access-Jwt-Assertion` on every request, including MP4 range requests, against the configured team signing keys, issuer, application audience and token expiry. Signing keys are cached for five minutes and refreshed with a cooldown. Missing, invalid or expired tokens are rejected with HTTP 401 (no Basic Auth challenge). Keep port 8080 private. Enable Protect with Access in the tunnel configuration for additional defense where available. Do not configure a Bypass policy for this hostname. Disable public caching of protected content. Check Cloudflare's applicable video delivery terms before deploying.

See https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/ for Access token validation details. Direct localhost requests without a valid signed Access header will return 401 by design; use the protected public hostname for testing.

### Troubleshooting Cloudflare Access

If the website returns Streamroom's "Valid Cloudflare Access token required" error, temporarily add:

```dotenv
AUTH_DEBUG=true
```

Restart and visit `https://<your-streaming-hostname>/_debug/headers` after signing in through Cloudflare. The endpoint returns JSON with the configured auth mode, whether Cloudflare header/cookie names were present, and a validation reason. It never outputs actual token, cookie, identity, IP address or header values. It intentionally runs before authentication so you can diagnose failures; it exposes no movie data. Disable the endpoint afterwards by setting `AUTH_DEBUG=false` and restarting.

- `missing_access_token`: ensure the whole hostname is protected by a self-hosted application, the policy is Allow (not Bypass), and the assertion reaches the origin.
- `issuer_mismatch`: copy your actual Cloudflare Access team domain into `CF_ACCESS_TEAM_DOMAIN`.
- `audience_mismatch`: use the exact Application Audience (AUD) tag for this application.
- `signing_keys_unavailable`: verify outbound DNS/HTTPS from the VM to the team domain and the VM clock.
- `token_expired`, `token_not_yet_valid`, or `invalid_issued_at`: re-authenticate and check the VM clock.
- `verified`: Streamroom accepted the signed token.

If the header is absent but the signed application cookie is present, optionally set `CF_ACCESS_COOKIE_FALLBACK=true`. That cookie must pass the same issuer, application audience, type, expiry and RSA signature validation; a supplied header always takes precedence. Prefer fixing the upstream header forwarding. Never expose the origin port publicly.

### Optional: Basic Auth

Set `AUTH_MODE=basic` and `USERS_JSON` to an object of usernames and unique passwords of at least 12 characters. Generate passwords with `openssl rand -hex 24`. The example password is rejected. Use HTTPS or SSH, never public unencrypted HTTP. Apply rate limiting at the edge if exposed publicly.

### Optional: no application authentication

Set `AUTH_MODE=none` only when a trusted upstream proxy enforces access controls for every path. The server refuses non-loopback binding in this mode. Any local process or unprotected proxy route can access the service. Prefer `cloudflare` for your Access deployment.

No in-app signup, password reset or multi-device session management is included.

### Upgrade from 1.0

Stop the existing service and replace its application files with this release (including `auth.mjs`), preserving `.env`, `data/` and `/srv/videos`. Add the Cloudflare variables above to your existing `.env`. Restart with `sudo systemctl restart streamroom` or `npm start` for a manual installation. The old `USERS_JSON` can be removed when using Cloudflare mode.

## Viewer profiles and playback synchronization

No extra account or database configuration is required. In Cloudflare mode Streamroom derives an opaque profile ID from the signature-verified JWT issuer and subject (`sub`) and shows the signed email in the header when present. Basic Auth uses the verified username. A service token with no subject, or `AUTH_MODE=none`, has no server-side profile and uses local browser progress.

Progress is saved on the system disk under `DATA_DIR/progress/` (one private JSON file per viewer). The authenticated API always selects storage using the verified identity, never an identity provided by the caller. The player saves periodically (about every 10 seconds), on seeking, pausing and closing. The library refreshes between sessions and checks progress immediately before playback. The last server-accepted write wins if two devices play the same title simultaneously. Browser termination or network failure can lose the last few seconds. Include the progress directory in your backups.

The older browser-local progress is **not automatically migrated** to a Cloudflare or Basic Auth profile, to avoid associating one user's history with another account. Movies are identified by their relative file paths, so renaming or moving a file changes its progress ID.

## Library

Name files `Interstellar (2014).mp4`, `Arrival (2016).mp4`, or explicitly set the movie ID using `Interstellar (2014) [tmdb-157336].mp4`. The scanner recurses through subfolders and refreshes every minute; the interface also has a rescan button. Ambiguous title matches are left unmatched instead of guessing. Metadata is cached on the system disk for seven days (unmatched titles retry after one day). Upload large files under a temporary extension, then rename to `.mp4` when finished. Film library only; no TV episode parsing yet.

Use H.264 video and AAC audio for broad browser support. For MP4 fast start, optionally remux offline:

```
ffmpeg -i input.mp4 -c copy -movflags +faststart output.mp4
```

## Run as a service

Copy the directory to `/opt/streamroom`, adjust ownership for a dedicated non-root `streamroom` user, keep `.env` private and make the data directory writable by that user. Install the included unit into `/etc/systemd/system/streamroom.service`. Adjust the Node executable path if `command -v node` is not `/usr/bin/node`.

```
sudo systemctl daemon-reload
sudo systemctl enable --now streamroom
sudo journalctl -u streamroom -f
```

## Test

`npm test` runs HTTP integration checks with a mocked TMDB API and dummy MP4 bytes. It tests per-viewer playback progress, persistence, simultaneous updates, authentication isolation, all authentication modes, signed Access token validation with locally generated RSA keys, scanning, metadata, range responses and cache persistence; it does not validate actual video decoding or live TMDB credentials or an actual Cloudflare Access deployment.

## TMDB attribution

This product uses the TMDB API but is not endorsed or certified by TMDB. TMDB is free for non-commercial use subject to its terms and attribution requirements. See https://developer.themoviedb.org/docs/faq and https://www.themoviedb.org/about/logos-attribution. The footer references TMDB's logo hosted by TMDB; verify the asset loads when deploying and replace it with a current approved logo from the official attribution page if needed.
