# KEATS MCP configuration

## Local settings

The MCP server uses standard input and output (stdio). The MCP client starts the server.
If your client supports an `env` field, add the settings to the `keats` server entry.

| Setting | Purpose | Default |
| --- | --- | --- |
| `KEATS_PROFILE` | Browser profile and saved session | `~/.local/share/keats-mcp/browser` |
| `KEATS_DOWNLOAD_DIR` | Download directory | `~/Downloads/keats-mcp` |
| `KEATS_CHROMIUM_PATH` | Path to a Chromium executable | Chromium from Playwright |

Use the same profile for `npm run login` and the MCP server. Keep the profile private because it contains your session. The server checks KEATS about every 15 minutes and saves updated cookies after a successful signed-in visit.

To use a system copy of Chromium, skip `npx playwright install chromium`. Set `KEATS_CHROMIUM_PATH` for both the login command and the MCP server.

### Automatic sign-in

Run `npm run login -- --save-auto-login` in a terminal.

Enter your university email and password. Enter the **Base32 setup key** from your authenticator setup. Microsoft typically lists the key under **Can't scan the QR code?** The setup key generates your six-digit codes. Leave the key blank if your account can sign in with only a password.

The command hides your password and setup key as you type. It stores them as plaintext in `keats-auto-login.json` in the profile. On macOS and Linux, only the file owner can access this file. Keep it out of version control and shared backups.

When the session expires, the server uses Chromium in the background to sign in and retry the KEATS request. If Microsoft requires a push approval or another interactive check, run `npm run login`. Restart the server after manual sign-in or to retry a failed automatic sign-in.

Run `npm run login -- --forget-auto-login` to remove the saved credentials.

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
| `KEATS_HOST_PROFILE` | Absolute path to an existing host profile directory |
| `KEATS_HOST_DOWNLOAD_DIR` | Absolute path to an existing host download directory |
| `KEATS_UID`, `KEATS_GID` | Numeric host user and group IDs, if they differ from `1000`. Use `id -u` and `id -g` to find them. |
| `KEATS_AUTO_LOGIN` | Set to `1` to enable automatic sign-in. |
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

If you set `OPENAI_API_KEY` and `ffmpeg` can extract audio from the video, the server sends the audio to OpenAI's `gpt-transcribe` model. It sends long recordings in segments. Transcription may incur API charges.

The server saves a private `.transcript.txt` file beside the video. If transcription fails, the result includes an error and the video stays on disk.

## Temporary download links

Set `KEATS_PUBLIC_URL` on the MCP server to the origin of your HTTPS download service. Run `node src/share-server.js` on the same machine. Use the same `KEATS_DOWNLOAD_DIR` for both processes.

Configure HTTPS and DNS for the service. Route `/download/` through a reverse proxy over a trusted network. Keep download URLs out of proxy access logs. Use `KEATS_SHARE_HOST` and `KEATS_SHARE_PORT` to change the default address, `127.0.0.1:8787`. Restart the MCP client after changing the server environment.

For Docker, run a second container with the same download mount and user IDs. This example uses the default host directory and publishes the service on the host's loopback interface.

```sh
docker run --rm --user "$(id -u):$(id -g)" \
  --mount "type=bind,src=$HOME/Downloads/keats-mcp,dst=/data/downloads" \
  -e KEATS_SHARE_HOST=0.0.0.0 -p 127.0.0.1:8787:8787 \
  keats-mcp node src/share-server.js
```

Anyone with a link can download the file for five minutes. The original file stays on disk. Video results include separate links for the video and, if available, its transcript.
