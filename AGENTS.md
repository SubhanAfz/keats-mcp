# Local checks

Use Node.js 22 or newer. Run `npm ci` once in a fresh worktree and again
when dependencies change. Reuse that install for source-only edits.

For a quick rerun, pass the affected test file directly to Node, for example
`node --test test/timetable.test.js`. Run `npm run lint` and `npm test` for
the full checks. The audio extraction test needs ffmpeg and skips without it.

## Windows PowerShell

Some agent shells put a partial Node installation first on PATH, so npm
fails with a missing `npm-prefix.js` or `npm-cli.js`. On those machines,
select a bundled npm before the first install or check.

```powershell
$npm = Get-Command npm.cmd -All | Where-Object {
    $bin = Join-Path (Split-Path $_.Source) 'node_modules\npm\bin'
    (Test-Path "$bin\npm-prefix.js") -and (Test-Path "$bin\npm-cli.js")
} | Select-Object -First 1
```

If this finds a launcher, use `& $npm.Source ci`, `& $npm.Source run lint`
and `& $npm.Source test` in that shell.
