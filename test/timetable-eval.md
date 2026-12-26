# Offline timetable replay

After `npm ci`, run `npm run eval:timetable`. Each passing question earns one point.
The same cases run in `npm test`. They start the real MCP server over stdio with
the local environment file and keep-alive disabled. A fake fetch serves only
synthetic calendars. No subscription, login, browser or model API is needed.

Edit a question in [timetable.test.js](timetable.test.js). The test name is the
prompt, the feed array supplies successive refreshes, and each `call` gives the
tool arguments. A number simulates an HTTP status and `null` a network failure.
Use invented data only. Each question starts with an empty cache.

## Review an assistant answer

Set `TIMETABLE_TRACE=1` before running the command, for example
`$env:TIMETABLE_TRACE='1'` in PowerShell. Each question prints the editable
[sample instructions](timetable-context.json), actual MCP tool definition,
and the arguments and response for each turn. The system, project and skill
instructions are synthetic and only used in this trace.

Give an offline assistant the context, question and tool definition. Reveal each
result in order. Compare the answer after each turn against the assertions and
the following rules. Score a question only if every turn is correct. Record
this score separately from the automated tool score. Keep the trace fixed
when comparing two sets of instructions.

- Report London times and distinguish a moved class from a cancelled class.
- Leave missing exam details unknown. A venue is not a format.
- On failed refresh, label old data and say the latest changes are unknown.
- A removed listing alone cannot confirm cancellation. Never repeat a feed link.

## Replay a historical server

With dependencies installed and the revision available locally, run this in a
POSIX shell from the repo root. The temporary directory inherits the current
dependencies. The tests and prompts stay fixed while the server code changes.

```sh
rev=f1a5bc6
dir=$(mktemp -d ./.replay-XXXXXX) || exit 1
git archive "$rev" src package.json | tar -x -C "$dir"
mkdir "$dir/test"
cp test/helpers.js test/timetable.test.js test/timetable-context.json "$dir/test/"
(cd "$dir" && node --test --test-reporter=spec test/timetable.test.js)
```

Remove the temporary directory after inspecting the results. Expected failures
provide a check on the replay itself.

| Revision | Passed | Failures |
| --- | --- | --- |
| `a20ab70` | 3/7 | Venue used as format, lowercase cancellation missed, feed language, invalid date |
| `f1a5bc6` | 5/7 | Feed language, invalid date |
| `84041af` | 6/7 | Invalid date |

The language case models a feed that returns HTTP 500 without British English.
Only that fixture checks the header so a transport failure cannot hide parser
regressions. The invalid date is a new synthetic case. It exposed an impossible
30 February appearing as a real move to 2 March.
