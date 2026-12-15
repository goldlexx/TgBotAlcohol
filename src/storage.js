import { medicalHold } from './safety.js';
import { today, zoneName } from './time.js';

export const stmt = (db, sql, ...args) => db.prepare(sql).bind(...args);
export const first = (db, sql, ...args) => stmt(db, sql, ...args).first();

export function parseObject(raw) {
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

export function validProfile(profile) {
  if (!profile || !Number.isSafeInteger(profile.base?.ms) || Math.abs(profile.base.ms) > 8640000000000000 ||
      !['day','minute','instant'].includes(profile.base.precision) ||
      typeof profile.zone !== 'string' || typeof profile.historyZone !== 'string') return false;
  try { zoneName(profile.zone); zoneName(profile.historyZone); return true; } catch { return false; }
}

export async function load(db, id, updateId = -1, subject = '', now = null) {
  const rows = (await db.batch([
    stmt(db, `SELECT u.*, j.next_due_at, j.slot, (SELECT json_group_array(local_day) FROM delivery_receipts
      WHERE user_id=u.id AND local_day>=date(?/1000, 'unixepoch', '-2 days') AND status<>'retry') AS reported_days
      FROM users u LEFT JOIN delivery_jobs j ON j.user_id=u.id WHERE u.id=?`, now, id),
    stmt(db, 'SELECT * FROM episodes WHERE user_id=? ORDER BY start,id', id),
    stmt(db, 'SELECT * FROM abstinence_intervals WHERE user_id=? ORDER BY start', id),
    stmt(db, 'SELECT * FROM habit_versions WHERE user_id=? ORDER BY effective', id),
    stmt(db, 'SELECT item.*,name.drink FROM habit_items item LEFT JOIN habit_drinks name USING(user_id,effective,line) WHERE item.user_id=? ORDER BY effective,line', id),
    stmt(db, 'SELECT 1 FROM update_dedup WHERE user_id=? AND update_id=?', id, updateId),
    stmt(db, 'SELECT 1 FROM deletion_markers WHERE subject=? AND update_id>=?', subject, updateId),
    stmt(db, 'SELECT days FROM achievements WHERE user_id=?', id)
  ])).map(row => row.results);
  const { next_due_at, slot, reported_days, ...user } = rows[0][0] ?? {};
  const items = Map.groupBy(rows[4], row => row.effective);
  const parsedProfile = user.profile == null ? null : parseObject(user.profile);
  const profileInvalid = user.profile != null && !validProfile(parsedProfile);
  const profile = profileInvalid ? null : parsedProfile;
  const parsedFsm = user.fsm == null ? {} : parseObject(user.fsm);
  const fsmInvalid = !parsedFsm || (parsedFsm.step != null &&
    (typeof parsedFsm.step !== 'string' || typeof parsedFsm.token !== 'string'));
  if (profile && Object.hasOwn(profile, 'trackingPaused')) {
    profile.medicalHold = medicalHold(profile);
    delete profile.trackingPaused;
  }
  return {
    user: rows[0].length ? user : undefined, profile, profileInvalid, fsmInvalid,
    fsm: fsmInvalid ? {} : parsedFsm, neutral: Boolean(user.neutral),
    job: slot == null ? null : { next_due_at, slot },
    reportedDays: JSON.parse(reported_days ?? '[]'),
    episodes: rows[1], intervals: rows[2], awards: new Set(rows[7].map(row => row.days)),
    habits: rows[3].map(row => ({ ...row, items: items.get(row.effective) ?? [] })),
    duplicate: rows[5].length > 0 || (updateId >= 0 && rows[6].length > 0),
    writes: []
  };
}

export function guard(db, condition, ...args) {
  return stmt(db, 'INSERT INTO transaction_guard(ok) SELECT 0 WHERE NOT (' + condition + ')', ...args);
}

export async function save(db, id, state, updateId, subject, now, outbox = []) {
  const old = state.user;
  const batch = [];
  const add = (sql, ...args) => batch.push(stmt(db, sql, ...args));
  if (old) batch.push(guard(db, 'EXISTS(SELECT 1 FROM users WHERE id=? AND generation=? AND rev=?)', id, old.generation, old.rev));
  else {
    batch.push(guard(db, 'NOT EXISTS(SELECT 1 FROM deletion_markers WHERE subject=? AND update_id>=?)', subject, updateId));
    add('INSERT INTO users(id,generation) VALUES (?,?)', id, crypto.randomUUID());
  }
  if (state.deleted) {
    add('INSERT INTO deletion_markers VALUES (?,?,?) ON CONFLICT(subject) DO UPDATE SET update_id=max(update_id,excluded.update_id),expires_at=excluded.expires_at', subject, updateId, now + 7 * 86_400_000);
    add('DELETE FROM users WHERE id=?', id);
  } else {
    add('INSERT INTO update_dedup VALUES (?,?,?)', id, updateId, now);
    if (state.changed) {
      add('UPDATE users SET rev=rev+1,fsm=?,profile=?,neutral=? WHERE id=?', JSON.stringify(state.fsm), state.profileInvalid ? old.profile : state.profile && JSON.stringify(state.profile), Number(state.neutral), id);
    }
    if (state.languageChanged) {
      // Do not touch profile, history, delivery epoch, jobs or queued payloads.
      add('UPDATE users SET rev=rev+1,language=?,language_manual=? WHERE id=?', state.language, Number(state.languageManual), id);
    }
    for (const [sql, ...args] of state.writes) add(sql, ...args);
    for (const [sequence, body] of outbox.entries()) {
      add("INSERT INTO delivery_outbox(user_id,update_id,sequence,body,status,due_at,attempts,lease_owner,created_at) VALUES (?,?,?,?,'ready',?,0,NULL,?) RETURNING id,user_id,update_id,sequence,body,status,due_at,attempts",
        id, updateId, sequence, JSON.stringify(body), now, now);
    }
  }
  const results = await db.batch(batch);
  return !state.deleted && outbox.length ? results.slice(-outbox.length).flatMap(row => row.results) : [];
}

export function saveTimeline(state, id, intervals) {
  state.intervals = intervals;
  state.timelineChanged = true;
  state.writes.push(['DELETE FROM abstinence_intervals WHERE user_id=?', id]);
  for (const period of intervals) {
    state.writes.push(['INSERT INTO abstinence_intervals VALUES (?,?,?,?)', id, period.start, period.end, period.precision]);
  }
}

export function saveAwards(state, id, awards, reset = false) {
  if (reset) state.writes.push([`DELETE FROM achievements WHERE user_id=?
    ${awards.length ? 'AND days NOT IN (' + awards.map(() => '?').join(',') + ')' : ''}`, id, ...awards]);
  for (const days of awards.filter(day => !state.awards.has(day))) {
    state.writes.push(['INSERT INTO achievements(user_id,days) VALUES (?,?) ON CONFLICT DO NOTHING', id, days]);
  }
}

export function saveHabit(state, id, habit, effective) {
  state.writes.push(['INSERT INTO habit_versions VALUES (?,?,?,?,?,?)', id, effective, habit.mode, habit.period, habit.currency, habit.budget]);
  for (const [line, row] of habit.items.entries()) {
    state.writes.push(['INSERT INTO habit_items VALUES (?,?,?,?,?,?,?,?)', id, effective, line, row.weekday, row.portions, row.ml, row.abv, row.price]);
    if (row.drink) state.writes.push(['INSERT INTO habit_drinks VALUES (?,?,?,?)', id, effective, line, row.drink]);
  }
  state.habits.push({ ...habit, effective });
}

export function reschedule(state, id, slot) {
  state.writes.push(['UPDATE users SET delivery_epoch=delivery_epoch+1 WHERE id=?', id]);
  state.writes.push(['DELETE FROM delivery_jobs WHERE user_id=?', id]);
  state.job = slot === null ? null : { next_due_at: slot, slot };
  if (slot !== null) {
    state.writes.push([`INSERT INTO transaction_guard(ok) SELECT 0 WHERE EXISTS(
      SELECT 1 FROM delivery_receipts WHERE user_id=? AND local_day=? AND status<>'retry')`, id, today(slot, state.profile.zone)]);
    state.writes.push(['INSERT INTO delivery_jobs VALUES (?,?,?)', id, slot, slot]);
  }
}
