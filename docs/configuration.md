# KEATS MCP configuration

Copy [`.env.example`](../.env.example) to `.env` and edit the settings you need.

## Local settings

The MCP server uses standard input and output (stdio). The MCP client starts the server.
Set variables in the `keats` server entry's `env` field, or place them in `.env` in the checkout directory (loaded automatically by `src/index.js`, `src/login.js`, and `src/share-server.js`; existing environment variables take precedence). Use `--env-file=/absolute/path/to/.env` (Node.js 22 or later) if your env file lives outside the checkout.

| Setting | Purpose | Default |
| --- | --- | --- |
| `KEATS_PROFILE` | Browser profile and saved session | `~/.local/share/keats-mcp/browser` |
| `KEATS_DOWNLOAD_DIR` | Download directory | `~/Downloads/keats-mcp` |
| `KEATS_CHROMIUM_PATH` | Path to a Chromium executable | Chromium from Playwright |
| `KEATS_AUTO_LOGIN` | Set to `0` to disable automatic sign-in | Enabled when credentials are saved |
| `KEATS_KEEP_ALIVE_URL` | KEATS page to request, as a path or an HTTPS URL on `keats.kcl.ac.uk` | `/my/` |
| `KEATS_KEEP_ALIVE_INTERVAL_SECONDS` | Whole seconds between requests, with `0` to disable keep-alive | `900` (15 minutes) |
| `OPENAI_API_KEY` | Enable [video transcripts](#video-transcripts) | Unset |
| `KEATS_PUBLIC_URL` | Enable [temporary HTTPS download links](#temporary-download-links) | Unset |
| `KEATS_TIMETABLE_URL` | Private [My Timetable subscription](#my-timetable) for this user | Unset |

Use the same profile for `npm run login` and the MCP server. Keep the profile private because it contains your session.

When keep-alive is enabled and a saved session or automatic sign-in credentials are available, the server requests the page at startup and then at the configured interval. It saves updated cookies after a successful signed-in visit. The maximum interval is 2,147,483 seconds. Restart the MCP client after changing these settings.

To use a system copy of Chromium, skip `npx playwright install chromium`. Set `KEATS_CHROMIUM_PATH` for both the login command and the MCP server.

### Automatic sign-in

Run `npm run login -- --save-auto-login` in a terminal.

Enter your university email and password. Enter the **Base32 setup key** from your authenticator setup. Microsoft typically lists the key under **Can't scan the QR code?** The setup key generates your six-digit codes. Leave the key blank if your account can sign in with only a password.

The command hides your password and setup key as you type. It stores them as plaintext in `keats-auto-login.json` in the profile. On macOS and Linux, only the file owner can access this file. Keep it out of version control and shared backups.

When the session expires, the server uses Chromium in the background to sign in and retry the KEATS request. If Microsoft requires a push approval or another interactive check, run `npm run login`. Restart the server after manual sign-in or to retry a failed automatic sign-in.

Run `npm run login -- --forget-auto-login` to remove the saved credentials.

## My Timetable

Use this only on a private, single-user MCP server. Anyone who can call its tools can read the timetable. The server fetches the official Scientia feed directly, so your phone, Apple Calendar and browser can be offline. No KEATS login is needed for this tool.

1. In KCL My Timetable, copy the **personal iCal subscription** link for your timetable. Use the ongoing subscription link, rather than a downloaded calendar file or a sign-in page.
2. In a private editor on the server, set `KEATS_TIMETABLE_URL` in its secret environment or ignored `.env` file. Use single quotes around the value in `.env` and restrict the file to its owner (mode `0600` on Linux). Keep the link out of chat, tool arguments, command history, logs, rendered Compose output and Git. The server uses HTTPS, upgrades `webcal` to HTTPS and rejects redirects.
3. Restart the MCP server or recreate its Compose container. Refresh the client's tool list and check a known class against My Timetable. Leaving the variable blank disables the tool. The KEATS `deadlines` tool works independently.

Ask “Where is my tutorial next week?” or “Refresh my timetable and check whether my TEST101 exam moved.” For example, a `timetable` call can use

```json
{ "from": "2027-01-11", "to": "2027-01-17", "module": "TEST101", "refresh": true }
```

Both dates are inclusive and select events **starting** on those Europe/London dates. Use the same date twice for one day. The optional module filter matches text in the summary or description, ignoring case. Timed events include the UTC offset. Floating times use London time. All-day end dates are exclusive. Check the supplied location and description for room, venue and exam details. The tool also returns `examFormat` when explicitly labelled. Missing information or an absent exam may reflect what the university publishes.

The first call fetches the feed. Calls reuse it for five minutes unless you set `refresh` to `true`. There is no background polling or notification service. `freshness` is `fresh` after a fetch or `cached` on reuse. `fetchedAt` records when this server read the feed. University updates can take longer to appear.

The server keeps the last two successful snapshots in memory. A restart clears them. The first result has `changes: null`. Later results compare against `comparedTo` and include changes that match either before or after the move. The same event ID follows a move when the provider preserves the UID and, for a recurring exception, the original occurrence. A new UID can look like a removal and an addition. Only `cancelled` or a `CANCELLED` status confirms cancellation. `no_longer_listed` can also mean an event fell outside the published window.

If a refresh fails, the tool reports `stale` with the last successful data or `unavailable` with `events: null`. Both return `changes: null` and retry on the next call. Check the server's access to the subscription if failures persist. Requests time out after 15 seconds and feeds are limited to 5 MiB.

## Docker

Create the host directories. Then build the image.

```sh
install -d -m 700 "$HOME/.local/share/keats-mcp/browser"
mkdir -p "$HOME/Downloads/keats-mcp"
docker compose build
```

Compose reads settings from the project's `.env` file. Keep this file private. The image includes Chromium and `ffmpeg`.

| Setting | Purpose |
| --- | --- |
| `KEATS_HOST_PROFILE` | Absolute path to an existing host profile directory. Defaults to `$HOME/.local/share/keats-mcp/browser`. |
| `KEATS_HOST_DOWNLOAD_DIR` | Absolute path to an existing host download directory. Defaults to `$HOME/Downloads/keats-mcp`. |
| `KEATS_UID`, `KEATS_GID` | Numeric host user and group IDs, if they differ from `1000`. Use `id -u` and `id -g` to find them. |
| `KEATS_AUTO_LOGIN` | Defaults to `0`. Set to `1` to enable automatic sign-in. |
| `KEATS_TIMETABLE_URL` | Optional personal [My Timetable subscription](#my-timetable). |
| `KEATS_KEEP_ALIVE_URL` | KEATS page to request. Defaults to `/my/`. |
| `KEATS_KEEP_ALIVE_INTERVAL_SECONDS` | Seconds between keep-alive requests. Defaults to `900`. Set to `0` to disable. |
| `OPENAI_API_KEY` | Enable [video transcripts](#video-transcripts). |
| `KEATS_PUBLIC_URL` | Enable [temporary download links](#temporary-download-links). |

For manual sign-in, use the [setup instructions](../README.md#setup) to install Node.js, dependencies, and Chromium on the host. Set `KEATS_PROFILE` to the host profile directory that Compose mounts. Run `npm run login` on the host. Repeat sign-in when the session expires.

For automatic sign-in, set `KEATS_AUTO_LOGIN=1` in the Compose `.env` file. Save credentials in the mounted profile.

```sh
docker compose run --rm --no-deps keats npm run login -- --save-auto-login
```

Restart the MCP client or tunnel service to recreate the container after manual sign-in or a change to `.env`.

Configure your MCP client to start the container and keep its input open. Replace the example path with the absolute path to your checkout.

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

Tool results use paths under `/data/downloads`. You can find the files in the host download directory.

### Systemd tunnel

For an existing OpenAI tunnel named `keats-tunnel.service`, use this MCP command.

```sh
docker compose --project-directory /absolute/path/to/keats-mcp run --rm -T --no-deps keats
```

The tunnel client restarts the MCP command if it exits. Use the supplied override to restart the tunnel service if it exits.

```sh
mkdir -p ~/.config/systemd/user/keats-tunnel.service.d
cp systemd/keats-tunnel-restart.conf ~/.config/systemd/user/keats-tunnel.service.d/restart.conf
systemctl --user daemon-reload
systemctl --user enable --now keats-tunnel.service
systemctl --user restart keats-tunnel.service
```

Run `systemctl --user stop keats-tunnel.service` to stop the tunnel and its container. Run `systemctl --user disable --now keats-tunnel.service` to also prevent the tunnel from starting at login. For Pi updates, see [Pi deployment](../deploy/README.md).

## Downloads

The server uses your KEATS permissions. It can download files and videos up to 1 GiB. The server supports only KEATS and Kaltura video sources. Kaltura downloads require a supported unencrypted MP4 stream. Some Kaltura formats and access restrictions can prevent downloads. Some KEATS pages load content in formats the server cannot read.

MCP resource links expire after five minutes and support files up to 10 MiB. For videos, the MCP resource link serves the transcript only. For other downloads, it serves the file. Some clients display these resources as attachments. Use [HTTPS links](#temporary-download-links) for larger files.

## Video transcripts

Install `ffmpeg` on the server's `PATH`. Set `OPENAI_API_KEY` in the MCP server environment or in a private `.env` file in the checkout. Environment variables take precedence over `.env`. Restart the MCP client.

When you call `download_file` with `transcribe: true` and the transcription dependencies are configured, the server sends the audio to OpenAI's `gpt-transcribe` model. It sends long recordings in segments. Transcription may incur API charges.

The server saves a private `.transcript.txt` file beside the video. If transcription fails, the result includes an error and the video stays on disk.

## Temporary download links

Set `KEATS_PUBLIC_URL` on the MCP server to the origin of your HTTPS download service. To disable HTTPS sharing for new downloads, leave the variable unset or blank and restart the MCP server. Downloads still save to disk, and eligible files remain available through MCP resource links. Existing HTTPS links expire on their original five-minute schedule.

To serve HTTPS download links, run `node src/share-server.js` from the checkout (it loads `.env` in the checkout automatically, or pass `--env-file=/path/to/.env` for another location). Use the same `KEATS_DOWNLOAD_DIR` for both processes.

Configure HTTPS and DNS for the service. Route `/download/` through a reverse proxy over a trusted network. Keep download URLs out of proxy access logs. Set the following variables in the download service environment. Restart the affected process after changing its environment.

| Setting | Purpose | Default |
| --- | --- | --- |
| `KEATS_SHARE_HOST` | Address the download service binds to | `127.0.0.1` |
| `KEATS_SHARE_PORT` | Port the download service listens on | `8787` |

For Docker, run a second container with the same download mount and user IDs. This example uses the default host directory and publishes the service on the host's loopback interface.

```sh
docker run --rm --user "$(id -u):$(id -g)" \
  --mount "type=bind,src=$HOME/Downloads/keats-mcp,dst=/data/downloads" \
  -e KEATS_SHARE_HOST=0.0.0.0 -p 127.0.0.1:8787:8787 \
  keats-mcp node src/share-server.js
```

Anyone with a link can download the file for five minutes. The original file stays on disk. Video results include separate links for the video and, if available, its transcript.
