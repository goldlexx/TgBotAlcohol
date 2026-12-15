import { first, guard, load, saveAwards, stmt, parseObject, validProfile } from './storage.js';
import { achievements, MILESTONES, reached } from './calculations.js';
import { FRESH, slotFor } from './schedule.js';
import { report } from './views.js';
import { report as reportEn } from './en/views.js';
import { DAY, today, hasReportDays } from './time.js';
import { accessList, allowed, message, telegram, TelegramError } from './telegram.js';

export const BATCH = 8;
const LEASE = 120_000;

const skipped = reason => console.info(JSON.stringify({ event: 'delivery_skipped', reason }));

export function outboxOutcome(error, attempts, now) {
  if (!error) return { status: 'sent', retry: null };
  if (error instanceof TelegramError) {
    if (error.code === 429 && attempts < 4) {
      return { status: 'retry', retry: now + Math.max(60_000, (Number(error.retry) || 0) * 1000) };
    }
    if (error.code >= 500 && attempts < 3) {
      return { status: 'retry', retry: now + 60_000 * attempts };
    }
    if (error.code === 403) return { status: 'blocked', retry: null };
    if (error.code > 0 && error.code < 500) return { status: 'rejected', retry: null };
  }
  return { status: 'unknown', retry: null };
}

export async function deliverOutbox(env, row, now, api = telegram) {
  const db = env.DB;
  if (!allowed(env, row.user_id)) {
    await stmt(db, 'DELETE FROM delivery_outbox WHERE id=?', row.id).run();
    skipped('outbox_not_allowed');
    return 'not_allowed';
  }
  const lease = crypto.randomUUID();
  const claimed = await first(db, `UPDATE delivery_outbox
    SET status='sending', attempts=attempts+1, due_at=?, lease_owner=?
    WHERE id=? AND status IN ('ready','retry','sending') AND due_at<=?
      AND NOT EXISTS(
        SELECT 1 FROM delivery_outbox p
        WHERE p.user_id=delivery_outbox.user_id AND p.id<delivery_outbox.id
          AND p.status IN ('ready','retry','sending')
      )
    RETURNING *`, now + LEASE, lease, row.id, now);
  if (!claimed) return null;

  // Bind a blocked response to the user revision observed before sending.
  const owner = await first(db, 'SELECT u.generation,u.rev,u.delivery_epoch FROM users u JOIN delivery_outbox o ON o.user_id=u.id WHERE u.id=? AND o.id=? AND o.lease_owner=?', claimed.user_id, claimed.id, lease);
  if (!owner) return null;
  let outcome;
  if (row.status === 'sending') {
    // A previous invocation claimed this item and died before recording the result.
    outcome = { status: 'unknown', retry: null };
  } else {
    let error = null;
    try {
      await api(env, 'sendMessage', JSON.parse(claimed.body));
    } catch (err) {
      error = err;
    }
    outcome = outboxOutcome(error, claimed.attempts, now);
  }

  if (outcome.status === 'sent') {
    await stmt(db, 'DELETE FROM delivery_outbox WHERE id=? AND lease_owner=?', claimed.id, lease).run();
    return 'sent';
  }
  if (outcome.retry !== null) {
    await stmt(db, 'UPDATE delivery_outbox SET status=?, due_at=?, lease_owner=NULL WHERE id=? AND lease_owner=?',
      outcome.status, outcome.retry, claimed.id, lease).run();
    skipped('outbox_' + outcome.status);
    return outcome.status;
  }
  if (outcome.status === 'blocked') {
    try {
      await db.batch([
        guard(db, 'EXISTS(SELECT 1 FROM users WHERE id=? AND generation=? AND rev=? AND delivery_epoch=?) AND EXISTS(SELECT 1 FROM delivery_outbox WHERE id=? AND lease_owner=?) AND NOT EXISTS(SELECT 1 FROM delivery_outbox WHERE user_id=? AND id>? AND update_id<>?)', claimed.user_id, owner.generation, owner.rev, owner.delivery_epoch, claimed.id, lease, claimed.user_id, claimed.id, claimed.update_id),
        stmt(db, 'DELETE FROM delivery_outbox WHERE user_id=?', claimed.user_id),
        stmt(db, 'DELETE FROM delivery_jobs WHERE user_id=?', claimed.user_id),
        stmt(db, "UPDATE users SET rev=rev+1,delivery_epoch=delivery_epoch+1,profile=CASE WHEN json_valid(profile) THEN json_set(profile,'$.frequency','off') ELSE profile END WHERE id=?", claimed.user_id)
      ]);
    } catch (error) {
      if (!String(error).includes('CHECK constraint failed')) throw error;
      await stmt(db, 'DELETE FROM delivery_outbox WHERE id=? AND lease_owner=?', claimed.id, lease).run();
      return skipped('outbox_stale_blocked');
    }
    skipped('outbox_blocked');
    return 'blocked';
  }
  await stmt(db, 'UPDATE delivery_outbox SET status=?, lease_owner=NULL WHERE id=? AND lease_owner=?',
    outcome.status, claimed.id, lease).run();
  skipped('outbox_' + outcome.status);
  return outcome.status;
}

async function restoreJobs(env, now, limit) {
  const db = env.DB;
  const chats = accessList(env);
  const { results } = await stmt(db, `WITH candidates AS (
      SELECT u.id, u.generation, u.delivery_epoch, CASE WHEN json_valid(u.profile) THEN u.profile END AS profile,
        CASE WHEN json_valid(u.profile) THEN json_extract(u.profile,'$.frequency') END AS frequency, a.start
      FROM users u JOIN abstinence_intervals a ON a.user_id=u.id AND a.end IS NULL
      WHERE (? IS NULL OR u.id IN (SELECT CAST(value AS INTEGER) FROM json_each(?) WHERE value=CAST(CAST(value AS INTEGER) AS TEXT)))
        AND a.start=(SELECT max(start) FROM abstinence_intervals WHERE user_id=u.id)
        AND NOT EXISTS(SELECT 1 FROM delivery_jobs WHERE user_id=u.id)
    )
    SELECT *, (SELECT json_group_array(local_day) FROM delivery_receipts
      WHERE user_id=candidates.id AND local_day>=date(?/1000,'unixepoch','-2 days')) AS receipt_days
    FROM candidates WHERE (frequency='daily'
      OR (frequency='milestones' AND start>?)
      OR (frequency IN ('weekly','selected') AND json_type(profile,'$.weekdays')='array'
          AND json_array_length(profile,'$.weekdays')>0
          AND NOT EXISTS(SELECT 1 FROM json_each(profile,'$.weekdays') WHERE type!='integer' OR value NOT BETWEEN 1 AND 7)))
    ORDER BY id LIMIT ?`, chats === null ? null : JSON.stringify(chats), JSON.stringify(chats), now, now - MILESTONES.at(-1) * DAY, limit).all();
  const writes = [];
  for (const row of results) {
    if (!allowed(env, row.id)) continue;
    const profile = parseObject(row.profile);
    if (!validProfile(profile)) continue;
    const state = { profile, intervals: [{ start: row.start, end: null }] };
    const receipts = new Set(JSON.parse(row.receipt_days));
    let slot = slotFor(state, now);
    while (slot !== null && receipts.has(today(slot, profile.zone))) {
      slot = slotFor(state, now, today(slot, profile.zone));
    }
    if (slot === null || slot <= now) continue;
    writes.push(stmt(db, `INSERT INTO delivery_jobs SELECT id,?,? FROM users
      WHERE id=? AND generation=? AND delivery_epoch=?
        AND NOT EXISTS(SELECT 1 FROM delivery_receipts WHERE user_id=users.id AND local_day=?)
      ON CONFLICT(user_id) DO NOTHING`, slot, slot, row.id, row.generation, row.delivery_epoch, today(slot, profile.zone)));
  }
  if (writes.length) await db.batch(writes);
}

async function deliver(env, job, now, api) {
  const db = env.DB, id = job.user_id;
  if (!allowed(env, id)) {
    await stmt(db, 'DELETE FROM delivery_jobs WHERE user_id=? AND next_due_at=? AND slot=?', id, job.next_due_at, job.slot).run();
    return skipped('not_allowed');
  }
  const state = await load(db, id);
  const p = state.profileInvalid ? null : state.profile;
  const series = state.intervals.at(-1);
  const matchesUser = 'EXISTS(SELECT 1 FROM users WHERE id=? AND delivery_epoch=? AND generation=?)';
  if (!state.user) return; // Jobs have an ON DELETE CASCADE foreign key.
  const { delivery_epoch: epoch, generation } = state.user;
  const ineligible = !p ? 'no_profile' : p.frequency === 'off' ? 'subscription_off'
    : !hasReportDays(p) ? 'missing_report_days' : series?.end !== null ? 'no_active_series' : null;
  if (ineligible) {
    await stmt(db, 'DELETE FROM delivery_jobs WHERE user_id=? AND next_due_at=? AND slot=? AND ' + matchesUser,
      id, job.next_due_at, job.slot, id, epoch, generation).run();
    return skipped(ineligible);
  }
  const seriesId = state.episodes.at(-1)?.id ?? 0;
  const localDate = today(job.slot, p.zone);
  const period = today(now, p.zone);
  const next = slotFor(state, p.frequency === 'milestones' ? Math.max(now, job.slot) : now, localDate);
  const previous = await first(db, `SELECT *, (SELECT max(milestone) FROM delivery_receipts
    WHERE user_id=? AND series=? AND status IN ('sent','reserved','unknown')) AS highest,
    EXISTS(SELECT 1 FROM delivery_receipts WHERE user_id=? AND series=? AND status IN ('sent','reserved','unknown')) AS previous_report
    FROM (SELECT 1) LEFT JOIN delivery_receipts ON user_id=? AND local_day=?`, id, seriesId, id, seriesId, id, localDate);
  const fresh = now - job.slot <= FRESH && localDate === period;
  const available = !previous.status || previous.status === 'retry';
  const latest = reached(now - series.start).at(-1);
  const since = p.frequency === 'milestones' ? 8 * DAY : (p.frequency === 'daily' ? 2 : 8) * DAY;
  const milestone = latest > (previous.highest ?? 0) && now - (series.start + latest * DAY) < since ? latest : null;
  const ready = fresh && available && (p.frequency !== 'milestones' || milestone !== null);
  const attempts = (previous.attempts ?? 0) + 1;
  const batch = [
    guard(db, matchesUser, id, epoch, generation),
    guard(db, 'EXISTS(SELECT 1 FROM delivery_jobs WHERE user_id=? AND next_due_at=? AND slot=?)', id, job.next_due_at, job.slot),
    stmt(db, 'DELETE FROM delivery_jobs WHERE user_id=?', id)
  ];
  if (next !== null) batch.push(stmt(db, 'INSERT INTO delivery_jobs VALUES (?,?,?)', id, next, next));
  if (ready) batch.push(stmt(db, `INSERT INTO delivery_receipts VALUES (?,?, 'reserved', ?,?,?)
    ON CONFLICT(user_id,local_day) DO UPDATE SET status='reserved',attempts=excluded.attempts,
    series=excluded.series,milestone=excluded.milestone`, id, localDate, attempts, seriesId, milestone));
  saveAwards(state, id, achievements(state.intervals, now));
  for (const [sql, ...args] of state.writes) batch.push(stmt(db, sql, ...args));
  try {
    await db.batch(batch);
  } catch (error) {
    if (String(error).includes('CHECK constraint failed')) return;
    throw error;
  }
  if (!ready) return skipped(!fresh ? 'slot_expired' : !available ? 'already_processed' : 'no_milestone');
  const outgoing = message(id, (state.user.language === 'en' ? reportEn : report)(state, now, id, localDate, {
    automatic: true, milestone, afterEpisode: seriesId !== 0 && !previous.previous_report
  }));
  if (!await first(db, 'SELECT 1 FROM users WHERE id=? AND delivery_epoch=? AND generation=?', id, epoch, generation)) return skipped('state_changed');
  let status = 'sent', retry = null;
  try {
    await api(env, 'sendMessage', outgoing);
  } catch (error) {
    const code = error instanceof TelegramError ? error.code : 0;
    const retryAt = now + Math.max(60_000, (Number(error?.retry) || 0) * 1000);
    if (code === 429 && attempts < 4 && retryAt <= job.slot + FRESH && today(retryAt, p.zone) === period) {
      status = 'retry';
      retry = retryAt;
    } else if (code === 403) status = 'blocked';
    else status = code > 0 && code < 500 ? 'rejected' : 'unknown';
  }
  const finish = [stmt(db, `UPDATE delivery_receipts SET status=? WHERE user_id=? AND local_day=? AND attempts=? AND
    EXISTS(SELECT 1 FROM users WHERE id=? AND generation=?)`, status, id, localDate, attempts, id, generation)];
  if (retry !== null) finish.push(stmt(db, `INSERT INTO delivery_jobs SELECT ?,?,? WHERE ${matchesUser}
    ON CONFLICT(user_id) DO UPDATE SET next_due_at=excluded.next_due_at,slot=excluded.slot`,
  id, retry, job.slot, id, epoch, generation));
  if (status === 'blocked') {
    finish.push(stmt(db, 'DELETE FROM delivery_jobs WHERE user_id=? AND ' + matchesUser, id, id, epoch, generation));
    finish.push(stmt(db, "UPDATE users SET rev=rev+1,delivery_epoch=delivery_epoch+1,profile=json_set(profile,'$.frequency','off') WHERE id=? AND delivery_epoch=? AND generation=?", id, epoch, generation));
  }
  await db.batch(finish);
  if (status !== 'sent') skipped('telegram_' + status);
}

export async function tick(env, now = Date.now(), api = telegram) {
  const db = env.DB;
  if (!db) return skipped('missing_database');
  await stmt(db, 'DELETE FROM deletion_markers WHERE subject IN (SELECT subject FROM deletion_markers WHERE expires_at<=? ORDER BY expires_at LIMIT 200)', now).run();
  if (Math.floor(now / 60_000) % 60 === 0) await db.batch([
    stmt(db, 'DELETE FROM update_dedup WHERE rowid IN (SELECT rowid FROM update_dedup WHERE created_at<? ORDER BY created_at LIMIT 1000)', now - 7 * DAY),
    stmt(db, 'DELETE FROM delivery_outbox WHERE id IN (SELECT id FROM delivery_outbox WHERE created_at<? ORDER BY created_at LIMIT 200)', now - 7 * DAY)
  ]);
  if (!env.TELEGRAM_TOKEN || accessList(env)?.length === 0) return skipped('missing_configuration');
  const due = await stmt(db, 'SELECT * FROM delivery_jobs WHERE next_due_at<=? ORDER BY next_due_at,user_id LIMIT ?', now, BATCH).all();
  const remaining = BATCH - due.results.length;
  const out = remaining > 0 ? await stmt(db, `SELECT o.* FROM delivery_outbox o
    WHERE o.status IN ('ready','retry','sending') AND o.due_at<=?
      AND NOT EXISTS(
        SELECT 1 FROM delivery_outbox p
        WHERE p.user_id=o.user_id AND p.id<o.id AND p.status IN ('ready','retry','sending')
      )
    ORDER BY o.due_at, o.id LIMIT ?`, now, remaining).all() : { results: [] };
  const outcomes = await Promise.allSettled([
    ...due.results.map(job => deliver(env, job, now, api)),
    ...out.results.map(row => deliverOutbox(env, row, now, api))
  ]);

  if (outcomes.some(result => result.status === 'rejected')) throw new Error('Scheduled delivery failed');
  const total = due.results.length + out.results.length;
  if (total < BATCH) await restoreJobs(env, now, BATCH - total);
}
