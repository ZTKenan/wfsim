// SPDX-License-Identifier: AGPL-3.0-or-later
// THE CONTRIBUTOR BADGES — worker/pg/badge_archive.sql. A closed
// calendar period is archived with its final ranking, the accounts whose rank
// reaches the last badge are granted one each, and each UTC day an account settled
// points in is the row the long-term contribution badge counts when it is read.
//
// THIS PASS ONLY WRITES BADGES: it never reads or reorders the compute queue, and
// it does nothing unless the worker sets `BADGES_ARCHIVE=1`. Idempotency is the
// database's own keys: a period with `settled_at`, one award per account and
// period, and a day with its row are written once, so a repeated settlement — or
// one that stopped part way — grants nothing twice. A closed window the ledger has
// not reached past `OVERDUE_MS` is returned overdue and logged by the cron, and
// `backfillPeriods` restores a range by hand where the ledger has fully credited
// it — the cron never backfills.
import { periodStarts, ranked, WORK_PER_POINT } from "./contribution.js";
import { iso } from "./instant.js";

/// THE ARCHIVE'S SWITCH: the owner sets `BADGES_ARCHIVE=1` on the worker, and a
/// deployment without it records no badge and touches no table.
export const badgesArchiveOn = (env) => env.BADGES_ARCHIVE === "1";

const DAY_MS = 86_400_000, WEEK_MS = 7 * DAY_MS;
/// A CLOSED WINDOW THE LEDGER HAS NOT REACHED this long past its end is reported
/// overdue by every pass that looks at it, so a stalled credit pipeline is a log
/// line instead of a silently missing badge.
const OVERDUE_MS = 6 * 3_600_000;
/// THE CATALOG: the badges the site publishes, and the only place their ids,
/// English names and thresholds are written. A ranking badge names the ranks of
/// its period it covers and is granted as it stands; the long-term one names the
/// UTC days contributed its stages mark, and `contributionState` reads them from
/// the day rows rather than writing an award. `shape`, `glyph` and `tone` are
/// what a badge draws itself with, and `GET /api/badges` returns this list as it
/// stands.
export const BADGES = [
  { id: "weekly_champion", name: "Weekly Champion", kind: "week", ranks: [1, 1], shape: "circle", glyph: "W", tone: 3 },
  { id: "weekly_top3", name: "Weekly Top 3", kind: "week", ranks: [2, 3], shape: "circle", glyph: "W", tone: 2 },
  { id: "weekly_top10", name: "Weekly Top 10", kind: "week", ranks: [4, 10], shape: "circle", glyph: "W", tone: 1 },
  { id: "weekly_top20", name: "Weekly Top 20", kind: "week", ranks: [11, 20], shape: "circle", glyph: "W", tone: 0 },
  { id: "monthly_champion", name: "Monthly Champion", kind: "month", ranks: [1, 1], shape: "circle", glyph: "M", tone: 3 },
  { id: "monthly_top3", name: "Monthly Top 3", kind: "month", ranks: [2, 3], shape: "circle", glyph: "M", tone: 2 },
  { id: "monthly_top10", name: "Monthly Top 10", kind: "month", ranks: [4, 10], shape: "circle", glyph: "M", tone: 1 },
  { id: "monthly_top20", name: "Monthly Top 20", kind: "month", ranks: [11, 20], shape: "circle", glyph: "M", tone: 0 },
  { id: "contribution", name: "Long-Term Contribution", kind: "day", ranks: null, stages: [7, 30, 90, 180, 365], shape: "shield", glyph: "V", tone: 0 },
];
/// THE RANKING BADGES, ordered per period by the last rank they cover: a rank
/// earns the first badge whose last rank it does not pass, so the catalog may
/// list them in any order.
const RANKING = BADGES.filter((b) => b.ranks);
const TIERS = {
  week: RANKING.filter((b) => b.kind === "week").sort((x, y) => x.ranks[1] - y.ranks[1]).map((b) => [b.ranks[1], b.id]),
  month: RANKING.filter((b) => b.kind === "month").sort((x, y) => x.ranks[1] - y.ranks[1]).map((b) => [b.ranks[1], b.id]),
};
/// The last rank the archive grants; one past it is archived and wins nothing.
const RANK_LIMIT = Math.max(...RANKING.map((b) => b.ranks[1]));
/// THE LONG-TERM BADGE'S THRESHOLDS, in UTC days contributed: the first five are
/// named for their day, and each further whole 365 days adds a star.
const LONG_TERM = BADGES.find((b) => b.kind === "day").stages;

/// THE INGEST PROGRESS THE ARCHIVE TRUSTS: the instant the credit pipeline's
/// repay pass has swept (`worker/task_credit.js` `repay`), so every answer with a
/// fact before it has been credited. A period or a day that ends after this
/// instant can still gain points, and settling it then would archive a table the
/// ledger can still change.
export async function ledgerThrough(env) {
  if (!env.LIBRARY) return null;
  const row = await env.LIBRARY.prepare("SELECT through FROM state_factory_progress WHERE name = 'repay'").first();
  return row ? row.through : null;
}

/// THE PERIOD THAT CLOSED BEFORE `now`: the Monday-to-Monday week, or the
/// 1st-to-1st month, both UTC — `worker/contribution.js` `periodStarts` owns that
/// calendar, so the page and the archive never disagree about where a week ends.
export function closedWindow(kind, now = Date.now()) {
  const { week, month } = periodStarts(now);
  if (kind === "week") {
    const end = Date.parse(week + "T00:00:00Z");
    return windowAt("week", iso(end - WEEK_MS));
  }
  if (kind !== "month") return null;
  const end = new Date(month + "T00:00:00Z");
  return windowAt("month", iso(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - 1, 1)));
}

/// THE PERIOD THAT OPENS AT `starts_at`: its end is the next week or the next
/// 1st, so a run that catches up walks them a whole period at a time.
export function windowAt(kind, starts_at) {
  const start = Date.parse(starts_at);
  if (kind === "week") return { starts_at, ends_at: iso(start + WEEK_MS) };
  if (kind !== "month") return null;
  const at = new Date(start);
  return { starts_at, ends_at: iso(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1)) };
}

/// THE PERIOD AFTER ONE THAT OPENS AT `starts_at`.
const nextWindow = (kind, starts_at) => windowAt(kind, starts_at).ends_at;

/// THE DAY THAT CLOSED BEFORE `now`, and whether its last hour is credited yet.
export function closedDay(now = Date.now()) {
  const start = Math.floor((now - DAY_MS) / DAY_MS) * DAY_MS;
  return { day: iso(start).slice(0, 10), starts_at: iso(start), ends_at: iso(start + DAY_MS) };
}

/// THE RANKING BADGE `rank` EARNS in `kind`'s period, or null past the last one.
export function rankBadge(kind, rank) {
  const tier = (TIERS[kind] || []).find(([upTo]) => rank <= upTo);
  return tier ? tier[1] : null;
}

/// THE LONG-TERM BADGE AS THE DAYS RECORD SAYS IT: `days` is the account's rows,
/// oldest first. Its length is the count, the stage is the last catalog threshold
/// that count passes (0 before the first), each whole year past 365 adds a star,
/// `reached` keeps the UTC day each stage was reached, `next` is the threshold of
/// the stage after it (null past the last) and `toNext` the days it still needs.
/// Reading derives all of it, so a missed pass cannot lose a stage and no award
/// row has to be written for it.
export function contributionState(days) {
  const total = days.length;
  const stage = LONG_TERM.filter((threshold) => total >= threshold).length;
  const next = stage < LONG_TERM.length ? LONG_TERM[stage] : null;
  return {
    days: total,
    stage,
    stars: total >= 730 ? Math.floor((total - 365) / 365) : 0,
    reached: LONG_TERM.map((threshold) => ({ days: threshold, day: days[threshold - 1] ?? null })),
    next,
    toNext: next == null ? null : next - total,
  };
}

/// THE ACCOUNT'S LONG-TERM BADGE, read from its day rows alone: the archive
/// settles the rows and this reads them, so the badge moves the moment a day
/// lands even if no settlement pass runs after it.
export async function contributionOf(env, account) {
  if (!env.ACCOUNTS) return null;
  const { results } = await env.ACCOUNTS.prepare(
    "SELECT day FROM record_contribution_days WHERE account = ?1 ORDER BY day",
  ).bind(account).all();
  return contributionState(results.map((r) => r.day));
}

/// THE PERIOD'S FINAL TABLE — `[{ account, rank, points }]` — from the hourly
/// ledger through the ownership span that held each device inside the window: the
/// join `worker/contribution.js` `spanWork` makes for the live ranking. A device
/// the library refuses counts for nobody, and a span whose account is gone is not
/// read. `points` is the whole point the page shows; the rank is settled on the
/// exact work behind it, and only equal work shares the earlier rank (1, 1, 3), so
/// an account a fraction ahead is never dropped by the order of the accounts it
/// ties with on the page. A tie breaks by account id so the same window always
/// yields the same table.
export async function periodStanding(env, from, until) {
  if (!env.ACCOUNTS || !env.LIBRARY) return [];
  const fromHour = from.slice(0, 13), untilHour = until.slice(0, 13);
  const { results: spans } = await env.ACCOUNTS.prepare(
    `SELECT verifier, account, from_hour, until_hour FROM record_compute_device_ownership_intervals
      WHERE account IS NOT NULL AND from_hour < ?2::text AND (until_hour IS NULL OR until_hour > ?1::text)`,
  ).bind(fromHour, untilHour).all();
  if (!spans.length) return [];
  const { results: devices } = await env.LIBRARY.prepare(
    `SELECT id FROM entity_compute_devices
      WHERE banned = 0 AND id IN (SELECT jsonb_array_elements_text((?1::text)::jsonb))`,
  ).bind(JSON.stringify([...new Set(spans.map((s) => s.verifier))])).all();
  const held = new Set(devices.map((d) => d.id));
  const rows = [];
  for (const s of spans) {
    if (!held.has(s.verifier)) continue;
    const f = s.from_hour > fromHour ? s.from_hour : fromHour;
    const u = s.until_hour && s.until_hour < untilHour ? s.until_hour : untilHour;
    if (f < u) rows.push({ v: s.verifier, a: s.account, f, u });
  }
  if (!rows.length) return [];
  const { results } = await env.LIBRARY.prepare(
    `SELECT s.a AS account, SUM(h.work) AS work
       FROM jsonb_to_recordset((?1::text)::jsonb) AS s(v text, a text, f text, u text)
       LEFT JOIN record_hourly_compute_totals h ON h.verifier = s.v COLLATE "C"
         AND h.hour >= s.f COLLATE "C" AND h.hour < s.u COLLATE "C"
      GROUP BY s.a`,
  ).bind(JSON.stringify(rows)).all();
  // THE SAME RANKING THE PAGE SHOWS, projected to the archive's own row: the
  // whole point admits the account, the exact work places it, and equal work
  // shares the place.
  return ranked(results.map((r) => {
    const work = Number(r.work || 0);
    return { account: r.account, work, points: Math.floor(work / WORK_PER_POINT) };
  }), "points", {
    work: (r) => r.work,
    id: (r) => r.account,
    project: (r, rank) => ({ account: r.account, rank, points: r.points }),
  });
}

/// ONE PERIOD SETTLED: the ranking archived, each account whose rank reaches the
/// last badge granted its tier once, and its counts raised by that grant. A period
/// already settled returns at once; one whose window the ledger's ingest has not
/// reached yet waits. A settlement that stopped part way resumes from the ranking
/// it already froze, so a later retry can never move an account between tiers.
/// `awards` counts the grants this call wrote.
async function settleWindow(env, kind, window, now) {
  const A = env.ACCOUNTS;
  const frozen = await A.prepare(
    "SELECT id, rankings::text AS rankings, settled_at FROM record_badge_periods WHERE kind = ?1 AND starts_at = ?2",
  ).bind(kind, window.starts_at).first();
  if (frozen && frozen.settled_at) return { kind, ...window, settled: true, already: true, awards: 0 };
  const through = await ledgerThrough(env);
  if (!through || through < window.ends_at) {
    const lag = now - Date.parse(window.ends_at);
    return { kind, ...window, settled: false, waiting: "ledger", awards: 0, lag_ms: lag, overdue: lag > OVERDUE_MS };
  }
  const rankings = frozen ? JSON.parse(frozen.rankings) : await periodStanding(env, window.starts_at, window.ends_at);
  const grants = rankings.filter((r) => r.rank <= RANK_LIMIT)
    .map((r) => ({ a: r.account, b: rankBadge(kind, r.rank), r: r.rank, p: r.points }));
  const at = iso(now);
  // THE PERIOD, ITS GRANTS AND THEIR COUNTS IN ONE STATEMENT: the counts rise
  // only for awards this statement actually inserted, so a repeated settlement
  // adds nothing, and the period is marked settled in the same statement — a
  // failure rolls the whole settlement back instead of leaving a half-written one.
  const { results } = await A.prepare(
    `WITH p AS (
       INSERT INTO record_badge_periods (kind, starts_at, ends_at, rankings, ledger_through, settled_at)
       VALUES (?1::text, ?2::text, ?3::text, (?4::text)::jsonb, ?7::text, ?6::text)
       ON CONFLICT (kind, starts_at) DO UPDATE
         SET ends_at = excluded.ends_at, rankings = excluded.rankings,
             ledger_through = excluded.ledger_through, settled_at = excluded.settled_at
         WHERE record_badge_periods.settled_at IS NULL
       RETURNING id
     ), g AS (
       SELECT * FROM jsonb_to_recordset((?5::text)::jsonb) AS g(a text, b text, r bigint, p bigint)
     ), a AS (
       INSERT INTO record_badge_awards (account, badge_id, period_id, rank, points, awarded_at)
       SELECT g.a, g.b, p.id, g.r, g.p, ?6::text FROM p, g
       ON CONFLICT DO NOTHING
       RETURNING account, badge_id
     ), c AS (
       INSERT INTO state_account_badge_counts (account, badge_id, count, first_at, last_at)
       SELECT a.account, a.badge_id, 1, ?6::text, ?6::text FROM a
       ON CONFLICT (account, badge_id) DO UPDATE
         SET count = state_account_badge_counts.count + 1, last_at = excluded.last_at
       RETURNING 1
     )
     SELECT account, badge_id FROM a`,
  ).bind(kind, window.starts_at, window.ends_at, JSON.stringify(rankings), JSON.stringify(grants), at, through).all();
  return { kind, ...window, settled: true, already: false, rows: rankings.length, awards: results.length };
}

/// ONE CLOSED PERIOD SETTLED, as `settleWindow` describes.
export async function settlePeriod(env, kind, now = Date.now()) {
  const window = closedWindow(kind, now);
  if (!window || !env.ACCOUNTS || !env.LIBRARY) return null;
  return settleWindow(env, kind, window, now);
}

/// THE EXPLICIT BACKFILL: every closed period of `kind` from `since` to the last
/// closed one, but only the ones whose whole window ends at or before the ledger's
/// through — the table it archives is the one the archive would have written then,
/// so nothing is guessed. A period the ledger has not fully credited is returned
/// as skipped and left alone. The cron never calls this; an operator runs it once
/// against the archived range it wants restored.
export async function backfillPeriods(env, kind, since, now = Date.now()) {
  if (!env.ACCOUNTS || !env.LIBRARY) return null;
  const closed = closedWindow(kind, now);
  if (!closed) return null;
  const start = windowAt(kind, since);
  if (!start) return null;
  const through = await ledgerThrough(env);
  const settled = [], skipped = [];
  for (let cursor = start.starts_at; cursor <= closed.starts_at; ) {
    const window = windowAt(kind, cursor);
    if (!through || through < window.ends_at) {
      skipped.push({ kind, ...window, waiting: "ledger" });
    } else {
      settled.push(await settleWindow(env, kind, window, now));
    }
    cursor = window.ends_at;
  }
  return { kind, from: start.starts_at, to: closed.starts_at, settled, skipped };
}

/// THE DAYS AN ACCOUNT SETTLED POINTS IN are what the long-term badges count, so
/// one run writes every UTC day after the last one it recorded up to the previous
/// day, once the ledger's ingest has reached it. A day nobody contributed in has
/// no row and is read again on the next pass, and the newest recorded day is
/// tried again so a day that stopped part way is completed; the read is one
/// indexed scan of a window smaller than a day.
export async function settleDays(env, now = Date.now()) {
  if (!env.ACCOUNTS || !env.LIBRARY) return 0;
  const yesterday = closedDay(now);
  const through = await ledgerThrough(env);
  if (!through || through < yesterday.ends_at) return 0;
  const A = env.ACCOUNTS;
  const last = await A.prepare("SELECT MAX(day) AS day FROM record_contribution_days").first();
  let start = last && last.day ? Date.parse(last.day + "T00:00:00.000Z") : Date.parse(yesterday.starts_at);
  if (start > Date.parse(yesterday.starts_at)) start = Date.parse(yesterday.starts_at);
  let written = 0;
  for (let at = start; at <= Date.parse(yesterday.starts_at); at += DAY_MS) written += await settleDayAt(env, at, now);
  return written;
}

/// ONE UTC DAY SETTLED: every account with points that day is written once, by a
/// single statement that leaves an account already recorded alone.
async function settleDayAt(env, start, now) {
  const A = env.ACCOUNTS;
  const day = iso(start).slice(0, 10);
  const rows = (await periodStanding(env, iso(start), iso(start + DAY_MS)))
    .map((r) => ({ a: r.account, p: r.points }));
  if (!rows.length) return 0;
  const { meta } = await A.prepare(
    `INSERT INTO record_contribution_days (account, day, points, settled_at)
     SELECT x.a, ?2::text, x.p, ?3::text
       FROM jsonb_to_recordset((?1::text)::jsonb) AS x(a text, p bigint)
     ON CONFLICT (account, day) DO NOTHING`,
  ).bind(JSON.stringify(rows), day, iso(now)).run();
  return meta.changes;
}

/// EVERY UTC DAY FROM `since` TO THE PREVIOUS DAY, written by hand when the
/// records have to be rebuilt (a launch backfill, or a repair after a bad run).
/// A day the ledger has not credited is skipped and reported, never guessed; the
/// long-term badge reads whatever days exist, so this writes nothing else.
export async function backfillDays(env, since, now = Date.now()) {
  if (!env.ACCOUNTS || !env.LIBRARY) return null;
  const start = Date.parse(since);
  if (!Number.isFinite(start)) return null;
  const through = await ledgerThrough(env);
  const yesterday = closedDay(now);
  const settled = [];
  const skipped = [];
  for (let at = start; at <= Date.parse(yesterday.starts_at); at += DAY_MS) {
    const day = iso(at).slice(0, 10);
    if (!through || through < iso(at + DAY_MS)) {
      skipped.push({ day, waiting: "ledger" });
      continue;
    }
    settled.push({ day, written: await settleDayAt(env, at, now) });
  }
  return { from: iso(start).slice(0, 10), to: yesterday.day, settled, skipped };
}

/// A JUDGED CORRECTION: the operator names the accounts a settled period must no
/// longer reward. Their rows leave the frozen table and their awards leave the
/// record; the accounts behind them close up in the same frozen order — tied
/// ranks stay tied, nothing is ranked again — and each one takes the badge of the
/// place it now holds, up to the last badge the period grants.
export async function revokeAwards(env, kind, startsAt, accounts, now = Date.now()) {
  if (!env.ACCOUNTS || !["week", "month"].includes(kind)) return null;
  const A = env.ACCOUNTS;
  const period = await A.prepare("SELECT id, rankings::text AS r FROM record_badge_periods WHERE kind = ?1 AND starts_at = ?2")
    .bind(kind, startsAt).first();
  if (!period) return null;
  const gone = new Set(Array.isArray(accounts) ? accounts : [accounts]);
  const kept = JSON.parse(period.r).filter((r) => !gone.has(r.account));
  let rank = 0;
  let prev = null;
  for (let i = 0; i < kept.length; i += 1) {
    if (prev === null || Number(kept[i].points) !== Number(prev)) rank = i + 1;
    kept[i].rank = rank;
    prev = kept[i].points;
  }
  const wanted = new Map(kept.filter((r) => rankBadge(kind, r.rank))
    .map((r) => [r.account, rankBadge(kind, r.rank)]));
  const { results: heldRows } = await A.prepare("SELECT account, badge_id FROM record_badge_awards WHERE period_id = ?")
    .bind(period.id).all();
  const held = new Map(heldRows.map((r) => [r.account, r.badge_id]));
  const writes = [];
  const take = (account, badge) => {
    writes.push(A.prepare("DELETE FROM record_badge_awards WHERE period_id = ?1 AND account = ?2").bind(period.id, account));
    writes.push(A.prepare("DELETE FROM state_account_badge_counts WHERE account = ?1 AND badge_id = ?2 AND count <= 1")
      .bind(account, badge));
    writes.push(A.prepare("UPDATE state_account_badge_counts SET count = count - 1 WHERE account = ?1 AND badge_id = ?2")
      .bind(account, badge));
  };
  const give = (account, badge) => {
    const row = kept.find((r) => r.account === account);
    writes.push(A.prepare("INSERT INTO record_badge_awards (period_id, account, badge_id, rank, points, awarded_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT DO NOTHING")
      .bind(period.id, account, badge, row.rank, row.points, iso(now)));
    writes.push(A.prepare(`INSERT INTO state_account_badge_counts (account, badge_id, count, first_at, last_at)
      VALUES (?1, ?2, 1, ?3, ?3)
      ON CONFLICT (account, badge_id) DO UPDATE SET count = state_account_badge_counts.count + 1, last_at = excluded.last_at`)
      .bind(account, badge, iso(now)));
  };
  for (const [account, badge] of held) if (wanted.get(account) !== badge) take(account, badge);
  for (const [account, badge] of wanted) if (held.get(account) !== badge) give(account, badge);
  writes.push(A.prepare("UPDATE record_badge_periods SET rankings = (?1::text)::jsonb WHERE id = ?2")
    .bind(JSON.stringify(kept), period.id));
  await A.batch(writes);
  await A.prepare("DELETE FROM state_account_badge_counts WHERE count <= 0").run();
  return {
    kind,
    starts_at: startsAt,
    removed: [...gone],
    kept: kept.length,
    dropped: [...gone].filter((a) => held.has(a)),
    promoted: [...wanted].filter(([account]) => !held.has(account)).map(([account]) => account),
  };
}

/// EVERY CLOSED PERIOD OF `kind` SINCE THE LAST ARCHIVED ONE, so a worker that
/// missed cron passes settles each period once instead of losing all but the
/// latest. Returns the run of the closed period it stopped at.
async function settlePeriods(env, kind, now) {
  const closed = closedWindow(kind, now);
  if (!closed) return null;
  const A = env.ACCOUNTS;
  const last = await A.prepare(
    "SELECT starts_at FROM record_badge_periods WHERE kind = ?1 ORDER BY starts_at DESC LIMIT 1",
  ).bind(kind).first();
  let cursor = last ? nextWindow(kind, last.starts_at) : closed.starts_at;
  let run = null;
  while (cursor && cursor <= closed.starts_at) {
    run = await settleWindow(env, kind, windowAt(kind, cursor), now);
    cursor = nextWindow(kind, cursor);
  }
  return run || settleWindow(env, kind, closed, now);
}

/// THE CRON'S WHOLE PASS, in the order the data allows: the closed days, then
/// every closed week and month since the last archived one. The long-term badge
/// is derived when it is read, so no pass touches it. It returns what it wrote so
/// a run can be read in the log.
export async function settleBadges(env, now = Date.now()) {
  if (!env.ACCOUNTS || !env.LIBRARY) return null;
  const days = await settleDays(env, now);
  const week = await settlePeriods(env, "week", now);
  const month = await settlePeriods(env, "month", now);
  return { days, week, month };
}
