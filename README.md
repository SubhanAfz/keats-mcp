<img src="assets/icon.svg" width="64" height="64" alt="">

# KEATS MCP

A local MCP server for reading King's College London's KEATS Moodle courses and deadlines, and downloading files hosted by KEATS. It uses HTTP requests and a saved KEATS session. A browser handles sign-in.

## Setup

Requires Node.js 20 or newer and a graphical desktop for sign-in.

```sh
npm install
npx playwright install chromium
npm run login
```

Sign in in the browser window, complete university sign-in and MFA, and wait for your KEATS dashboard. Return to the terminal and press Enter to save the session and close the browser. The login browser uses its own profile and saves its session for the server. Restart the MCP server after manual sign-in so it loads the new session. If using a system Chromium, set `KEATS_CHROMIUM_PATH` to its executable for both commands instead of installing Playwright's browser.

Add this server to your MCP client, replacing the path with the absolute path to this checkout:

```json
{
  "mcpServers": {
    "keats": {
      "command": "node",
      "args": ["/absolute/path/to/keats-mcp/src/index.js"]
    }
  }
}
```

The server communicates over stdio. Restart your MCP client after changing its configuration. Set `KEATS_PROFILE` to change the browser profile location and `KEATS_DOWNLOAD_DIR` to change the download folder (default `~/Downloads/keats-mcp`). Use the same profile for the login command and the MCP server. Keep the profile private because it contains your authenticated session. The server checks KEATS about every 15 minutes while running and saves updated cookies after a successful signed-in visit.

## Optional auto-login

With Chromium installed, run this in a terminal to save your sign-in details:

```sh
npm run login -- --save-auto-login
```

Enter your university email, password, and the **Base32 setup key** from your authenticator enrollment. Microsoft typically shows the key under **Can't scan the QR code?** during setup. The setup key generates your six-digit codes. Leave it blank if your account can sign in with just a password.

The password and setup key are hidden during entry and stored as plaintext in `keats-auto-login.json` in the profile, with owner-only permissions on macOS and Linux. Keep the profile private and out of version control and shared backups.

When the server detects a signed-out session, it opens Chromium in the background, signs in, and retries the KEATS request. If Microsoft requires an authenticator push approval or another interactive check, use `npm run login`. After a failed auto-login attempt, restart the server to try again. Run `npm run login -- --forget-auto-login` to remove the saved credentials.

## Venio attendance

Use `auto-venio` on a machine with Chromium and a graphical desktop. Pass the attendance code you received for your class:

```sh
npm run auto-venio -- YOUR_CODE
```

The command opens the same browser profile as `npm run login` and reuses its King’s sign-in. It also uses the existing KEATS auto-login settings if Microsoft asks you to sign in again. If interactive sign-in is required, finish it in the browser window. Use the same `KEATS_PROFILE` and `KEATS_CHROMIUM_PATH` settings for both commands, and close the KEATS login window before starting `auto-venio`.

If Venio offers check-in for several classes, the command prompts you to select the class. It submits the code through Venio’s form and checks the refreshed attendance record.

### WhatsApp code candidates

On Windows, run `npm run whatsapp:link:window` to open a pairing window with a QR code that refreshes automatically. On other platforms, `npm run whatsapp:link` prints the path to the current QR image. Scan the code from **Linked Devices** in WhatsApp. The WhatsApp session is stored in `~/.local/share/auto-venio/whatsapp`. Set `AUTO_VENIO_WHATSAPP_AUTH` to use another private directory.

```sh
npm run whatsapp:listen -- "Exact group title"
```

The listener watches new text messages in the selected group. It prints a candidate when the message contains just 1–10 digits, ignoring surrounding whitespace. It preserves leading zeroes. It sends no WhatsApp messages, receipts, or presence updates. WhatsApp still receives the protocol traffic needed to keep the linked device connected.

For automatic check-in, verify the Venio sign-in once, then run the watcher with the group name:

```sh
npm run auto-venio -- --sign-in
npm run auto-venio:whatsapp -- "Exact group title"
```

The watcher submits codes one at a time through `auto-venio`. When several classes are open for check-in, use the manual command to select the class.

## Docker

Create the default host directories and build the image:

```sh
install -d -m 700 "$HOME/.local/share/keats-mcp/browser"
mkdir -p "$HOME/Downloads/keats-mcp"
docker compose build
```

Compose reads the project `.env` file automatically. Set `OPENAI_API_KEY` there for transcription and `KEATS_PUBLIC_URL` for temporary HTTPS links if needed. To use a different host profile or download directory, set `KEATS_HOST_PROFILE` or `KEATS_HOST_DOWNLOAD_DIR` to its absolute path. Both directories must exist. Set `KEATS_UID` and `KEATS_GID` to your numeric user and group IDs (find them with `id -u` and `id -g`) if they differ from 1000. Keep `.env` private.

For manual sign-in, run `npm run login` on the host with `KEATS_PROFILE` pointing to the profile mounted by Compose. When the session expires, sign in again and restart the container.

If you already deploy to a Pi, first run `git pull --ff-only` from the Compose checkout used by the tunnel. To enable automatic sign-in, set `KEATS_AUTO_LOGIN=1` in the Compose `.env` file and save your credentials in the mounted profile using a terminal:

```sh
docker compose run --rm --no-deps keats npm run login -- --save-auto-login
```

The image includes Chromium for automatic sign-in. After changing `.env`, restart the MCP client or tunnel service so Compose creates a new container with the updated settings.

The MCP server communicates over stdio, so its client must start it and keep its input open. Configure the client to use Compose, replacing the example path with this checkout's absolute path:

```json
{
  "mcpServers": {
    "keats": {
      "command": "docker",
      "args": ["compose", "--project-directory", "/absolute/path/to/keats-mcp", "run", "--rm", "-T", "keats"]
    }
  }
}
```

Container paths in tool results start with `/data/downloads`; the files are also available in the mounted host download directory. The image includes `ffmpeg`. The `.env` file is not included in the image; Compose passes the configured values at runtime. Recreate the container after changing them.

If you run an OpenAI tunnel client as a systemd user service named `keats-tunnel.service`, configure its stdio MCP command as `docker compose --project-directory /absolute/path/to/keats-mcp run --rm -T --no-deps keats`. The tunnel client restarts its MCP command if it exits. To also restart the tunnel service whenever it exits, install the supplied systemd override:

```sh
mkdir -p ~/.config/systemd/user/keats-tunnel.service.d
cp systemd/keats-tunnel-restart.conf ~/.config/systemd/user/keats-tunnel.service.d/restart.conf
systemctl --user daemon-reload
systemctl --user enable --now keats-tunnel.service
systemctl --user restart keats-tunnel.service
```

This override applies to an existing tunnel service; it does not install or configure the tunnel client. Stop both the tunnel and its container with `systemctl --user stop keats-tunnel.service`. A manual stop does not trigger a restart. Use `systemctl --user disable --now keats-tunnel.service` to also prevent it starting at login.

For the optional download service, run a second container with the same download mount and user IDs, publishing only to the host's loopback interface. Configure the HTTPS reverse proxy as described below:

```sh
docker run --rm --user "$(id -u):$(id -g)" \
  --mount "type=bind,src=$HOME/Downloads/keats-mcp,dst=/data/downloads" \
  -e KEATS_SHARE_HOST=0.0.0.0 -p 127.0.0.1:8787:8787 \
  keats-mcp node src/share-server.js
```

## Tools

- `list_courses`: course overview and links.
- `course`: course page and links, using its numeric ID.
- `deadlines`: upcoming KEATS calendar events, including deadlines that appear in the calendar.
- `read_page`: read another KEATS page, such as an assignment or activity.
- `download_file`: download a KEATS-hosted file, direct video, or supported Kaltura course recording, up to 1 GiB, to the local download folder. Videos are automatically transcribed when configured; the result contains the video and transcript paths, or a transcription error alongside the saved video.

Pages and their links reflect the signed-in account's permissions. Kaltura downloads use your KEATS access and a supported unencrypted MP4 playback stream. Recordings with other launch formats, access restrictions, or DRM may not be downloadable. Other external video services are not supported. Some Moodle interfaces load content dynamically or use formats this initial implementation cannot read. The calendar may not include every deadline, so check individual assignments too. The MCP tools read pages and files, including course listings from Moodle’s read-only AJAX endpoint. A separate browser handles Microsoft sign-in. Course pages, calendar access, and a PDF download have been tested with a signed-in account.

## Video transcripts

Install `ffmpeg` and make it available on the server's `PATH`, and set `OPENAI_API_KEY` in the MCP server environment or in a `.env` file at the root of this checkout. Environment variables take precedence over `.env`. Keep that file private. For example, add `"env": { "OPENAI_API_KEY": "your-api-key" }` to the `keats` server configuration. Restart the MCP client after changing it. Each downloaded video is converted to audio and sent to the OpenAI transcription API using `gpt-transcribe`; longer recordings are sent in segments. This sends the recording audio to OpenAI and may incur API charges. The transcript is saved as a private `.transcript.txt` file beside the video. If transcription fails, the download result includes an error and the video remains saved. Non-video downloads do not invoke transcription.

## Temporary HTTPS download links

Set `KEATS_PUBLIC_URL` on the MCP server to your HTTPS download-service origin to include a five-minute bearer link in `download_file` results. Anyone with the link can download the file until it expires; the original local file is retained. Keep proxy access logs from recording the URL. Run `node src/share-server.js` on the same machine, with the same `KEATS_DOWNLOAD_DIR`, and reverse-proxy `/download/` to it over a trusted network. `KEATS_SHARE_HOST` and `KEATS_SHARE_PORT` control its bind address (defaults: `127.0.0.1:8787`). The service removes expired link records and refuses expired links even before cleanup. Configure HTTPS and DNS separately. Restart the MCP server after setting its environment.

Video download results include separate temporary HTTPS links for the video and, when transcription succeeds, its transcript. For videos, the MCP resource link refers only to the transcript, not the video. Non-video downloads continue to return an MCP resource link for the downloaded file. MCP resources are limited to 10 MiB and expire after five minutes; whether they appear as attachments depends on the client. Larger files remain available through HTTPS when configured.
