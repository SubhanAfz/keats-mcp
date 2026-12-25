# Pi deployment

GitHub Actions runs `npm ci`, `npm run lint`, and `npm test` (plus a separate `npm audit` job) on pull requests and pushes to `main`. When the current `main` revision passes, the workflow advances `deploy/pi`. The Pi checks that branch every two minutes after the previous attempt finishes. It builds the image from that Git revision and restarts the existing `keats-tunnel` and `keats-download` user services. A failed startup restores the previous `keats-mcp` image. The Git checkout and runtime configuration used by the tunnel, saved session, and downloads stay in their existing locations.

## Install on an existing Pi

For [My Timetable](../docs/configuration.md#my-timetable), the tunnel's runtime Compose file must pass `KEATS_TIMETABLE_URL` to the `keats` service. Image rollouts leave that file unchanged. Apply the corresponding line from [compose.yaml](../compose.yaml) to the runtime copy, set the secret privately in that project's `.env`, then restart `keats-tunnel.service`. Leave the download service and deployment timer free of the secret.

Connect with `tailscale ssh pi` and run the following from a checkout containing these files. The Pi needs Docker, Git, Bash, curl, and a GitHub SSH key with read access to this repository. The tunnel should use the `keats-mcp` image through Compose with project name `keats-mcp`. The download service uses its existing `KEATS_SHARE_HOST` and `KEATS_SHARE_PORT` and binds `$HOME/Downloads/keats-mcp` into the container. Keep its download directory and UID/GID aligned with Compose (`KEATS_HOST_DOWNLOAD_DIR`, `KEATS_UID`, `KEATS_GID`) because share records are written `0600` in a `0700` directory.

```sh
install -d -m 700 ~/.local/state/keats-deploy
git init --bare ~/.local/state/keats-deploy/source.git
git -C ~/.local/state/keats-deploy/source.git remote add origin git@github.com:SubhanAfz/keats-mcp.git
install -D -m 755 deploy/pi-deploy.sh ~/.local/share/keats-deploy/pi-deploy.sh
install -D -m 644 systemd/keats-download-container.conf ~/.config/systemd/user/keats-download.service.d/container.conf
install -D -m 644 systemd/keats-deploy.service ~/.config/systemd/user/keats-deploy.service
install -D -m 644 systemd/keats-deploy.timer ~/.config/systemd/user/keats-deploy.timer
```

If GitHub authentication requires a dedicated SSH key, set `core.sshCommand` in `source.git` to point to that key with `IdentitiesOnly=yes` and `BatchMode=yes`. Enable systemd user lingering for the Pi account so the timer runs when it is logged out.

The health check expects HTTP 404 from the download service at `/`. For the Pi whose download service binds to the Docker bridge, set the health URL before the first rollout. Use the service's bind address and port here, or keep the unit default if it listens on `127.0.0.1:8787`.

Set these variables in `keats-deploy.service` or a systemd override.

| Setting | Purpose | Service default |
| --- | --- | --- |
| `KEATS_DEPLOY_STATE` | Directory for the deployment repository and revision state | `~/.local/state/keats-deploy` |
| `KEATS_SHARE_HEALTH_URL` | URL the deployment service checks after rollout | `http://127.0.0.1:8787/` |

```sh
install -d ~/.config/systemd/user/keats-deploy.service.d
printf '%s\n' '[Service]' 'Environment=KEATS_SHARE_HEALTH_URL=http://172.19.0.1:8787/' > ~/.config/systemd/user/keats-deploy.service.d/health.conf
```

Once the first successful `main` run has published `deploy/pi`, activate the rollout and the timer.

```sh
systemctl --user daemon-reload
systemctl --user start keats-deploy.service
systemctl --user enable --now keats-deploy.timer
```

Use `journalctl --user -u keats-deploy.service` for build and rollout logs. The active commit is recorded in `~/.local/state/keats-deploy/revision`. The image tagged `keats-mcp:previous` is available for manual rollback. Stop the timer before manually changing the active image. Reinstall the deployment script or systemd units when those files change.
If the old Auto Venio watcher was enabled, disable it and reinstall the deployment script before deploying this revision:

```sh
systemctl --user disable --now keats-auto-venio.service
install -D -m 755 deploy/pi-deploy.sh ~/.local/share/keats-deploy/pi-deploy.sh
```
