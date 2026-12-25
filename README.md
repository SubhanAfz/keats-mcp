<img src="assets/keats-mcp.png" width="120" height="120" alt="King's College London K with MCP beneath it">

# KEATS MCP

Read courses, check calendar deadlines, and download files from King's College London's KEATS in your MCP client.

## Setup

You need Node.js 22 or later and a desktop that can open Chromium. Clone this repository. Run these commands from the checkout.

```sh
npm ci
npx playwright install chromium
npm run login
```

Sign in to KEATS in Chromium. When the KEATS dashboard appears, press Enter in the terminal to save your session.
Keep the browser profile private because it contains your session.

Add this entry to your MCP client's configuration. Replace the example path with the absolute path to `src/index.js` in your checkout.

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

Restart your MCP client. Ask it to list your KEATS courses to check the connection.

If your session expires, run `npm run login` again. Then restart your MCP client.

## Tools

| Tool | What it does |
| --- | --- |
| `list_courses` | List your courses and their links. |
| `course` | Read a course by its numeric ID. |
| `deadlines` | List upcoming events and deadlines on the KEATS calendar. |
| `timetable` | Look up classes, tutorials and exams by date or module, including changes since the previous refresh. Requires a [private My Timetable subscription](docs/configuration.md#my-timetable). |
| `read_page` | Read the text and links on a KEATS page. |
| `download_file` | Save a KEATS file or video, or a supported Kaltura recording. Optional transcription requires `transcribe: true`. |

Check individual assignments for deadlines that may be missing from the calendar.

## Documentation

- [Local settings and automatic sign-in](docs/configuration.md#local-settings)
- [Example environment file](.env.example)
- [Docker setup](docs/configuration.md#docker)
- [Downloads and limits](docs/configuration.md#downloads)
- [Video transcripts](docs/configuration.md#video-transcripts)
- [Temporary download links](docs/configuration.md#temporary-download-links)
- [Raspberry Pi deployment](deploy/README.md)
