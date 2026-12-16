# Data flow (review copy)

This documents exactly what the service reads, what it keeps, for how long, and
what it serves. It pairs with a fixed review version (tag `review-1` of this
repository's fork). The only third-party input is WFSim's public contributor
feed.

## 1. Sources

| source | what is read | how often | notes |
| --- | --- | --- | --- |
| `https://cdn.wfsim.app/stats/contributors.json` | the whole public leaderboard: rotating `key`, optional `name`, optional `profile`, `points`, `week`, `recent`, `curve` | once per sampling interval (default 1 hour) | every contributor on the public list is recorded, with no rank cut-off; the service never asks WFSim for private data and cannot see accounts that are not published |
| engine release endpoints (`wfsim.app/release.json`, simfleet releases) | release markers only | every 5 minutes when enabled | kept for the standalone build; the official `/stats/` page will not show engine markers |

`curve` is the only per-person privacy flag: it is `true` only while that person
has chosen to publish a personal curve. Rows without `curve` (or with
`curve: false`) are never stored per person.

## 2. Storage

One JSON file (`dataFile`), rewritten atomically after each sample. Three kinds
of records:

| record | shape | retention |
| --- | --- | --- |
| snapshot `entries[]` | `{t, p, w, r, i, g?}` — one `points` / week / month entry per recorded contributor, in the same order, plus stable integer ids | 7 days raw, hourly up to 90 days, 6-hourly up to 400 days, dropped after 400 days |
| personal curve `curves{}` | `"p:<profile>"` or `"n:<name>"` -> `{name, pts:[[t, points]]}` | `curveKeepDays` (default 30), pruned with hourly thinning past 7 days |
| local view state `leftmarks`, `logline` | display helpers (left boundary, log split) | until reset |

400 days is the outer limit of the snapshot archive: older samples are thinned,
never kept, because the publisher's own leaderboard only exposes a rolling
window and a copy that keeps more would outlive the data it describes. There is
no export: importing and exporting were leftovers from the userscript era and
are gone from the page, the HTTP surface and the CLI.

## 3. Withdrawal

- `curve: false` (or a row that turns anonymous) -> the service stops sampling
  and deletes that person's series on the next successful fetch.
- A row that leaves the rankings is **not** treated as a withdrawal: its series
  stops growing and expires after `curveKeepDays`.
- If the feed stops refreshing, the page must not keep presenting an old
  authorisation as current. When the last successful fetch is older than
  `max(2 x sampleMs, 2 h)`, `/api/meta` reports `stale: true` and `/api/curves`
  answers with no series even though the file still holds them; a resumed feed
  makes them visible again. This covers a broken upstream, an expired
  certificate, a dead sampler or a copy that is simply not being refreshed.
- There is no separate deletion API: the public service has no write endpoints.

## 4. Serving

| endpoint | returns | visibility |
| --- | --- | --- |
| `GET /api/meta` | counts, sample interval, `curveKeepDays`, last upstream time, `stale` | public |
| `GET /api/bootstrap` | recent snapshots, id -> name table, left-marks, log line, the full current member list (public fields only) | public |
| `GET /api/history` `?days=` | snapshot series | public |
| `GET /api/curves` | `{"curves":[{"key","name","pts"}]}` | public; only rows that opted in, hidden while `stale` |
| `GET /api/contributors` | proxy of the public feed | public |
| `GET /api/leftmarks`, `/api/logline` | display state | public |
| `GET /api/engine-events` | release markers | public, informational |

Every `/api/*` write is `405`; maintenance runs locally through
`server/tools/dc.js` while the HTTP service is stopped (a lock file prevents
concurrent writers). CORS answers only the WFSim origins, never `*`.

## 5. Run the review demo

```
DC_DEMO=1 DC_DATA=server/data/sample.json node server/server.js
```

`sample.json` is synthetic (`server/tools/make-sample.mjs`, seeded, no real
accounts, 288 hourly snapshots over 12 days). Demo mode never fetches or stores
anything and never writes the lock file.
