<img src="assets/icon.svg" width="64" height="64" alt="">

# KEATS MCP

A local MCP server for reading King's College London's KEATS Moodle courses and deadlines, and downloading files hosted by KEATS. It uses a signed-in browser profile because a Moodle web-service token was not available in the original investigation.

## Setup

Requires Node.js 20 or newer and a graphical desktop for sign-in.

```sh
npm install
npx playwright install chromium
npm run login
```

Sign in in the browser window, complete university sign-in and MFA, and wait for your KEATS dashboard. Return to the terminal and press Enter to save the session and close the browser. The server uses its own profile; it does not copy an existing browser session. Run the login command again when the session expires. Close the MCP server before signing in again, because only one process can use the profile at a time. If using a system Chromium, set `KEATS_CHROMIUM_PATH` to its executable for both commands instead of installing Playwright's browser.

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

The login command opens a separate browser window, where you sign in yourself; it saves the session cookies locally after you press Enter in the terminal. The server communicates over stdio. Restart your MCP client after changing its configuration. Set `KEATS_PROFILE` to change the browser profile location and `KEATS_DOWNLOAD_DIR` to change the download folder (default `~/Downloads/keats-mcp`). Set environment variables in your MCP client's server configuration as well as when logging in if needed. The profile contains your authenticated session: keep it private and don't share it. While the MCP server runs, it visits KEATS approximately every 15 minutes and saves updated cookies after a successful signed-in visit. This may extend an idle session if King’s permits it; the server cannot bypass expiry, revocation or MFA. Sign in again if the session expires. Refreshing stops while the MCP server is not running.

## Tools

- `list_courses`: course overview and links.
- `course`: course page and links, using its numeric ID.
- `deadlines`: upcoming KEATS calendar events, including deadlines that appear in the calendar.
- `read_page`: read another KEATS page, such as an assignment or activity.
- `download_file`: download a KEATS-hosted file or direct video link, up to 1 GiB, to the local download folder. The result contains the local path.

Pages and their links reflect the signed-in account's permissions. Course pages can contain links to other services, including lecture-capture platforms; this server cannot authenticate to or download from those services. Some Moodle interfaces load content dynamically or use formats this initial implementation cannot read. The calendar may not include every deadline, so check individual assignments too. The server only opens KEATS URLs and does not submit forms, assignments or other changes. It may need adjustments for the university's particular KEATS configuration; it has not yet been tested against a signed-in account.
