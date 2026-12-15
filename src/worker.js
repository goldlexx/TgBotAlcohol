import { localizedDialog, localizedTimezone, localeViews, resolveLanguage } from './locale.js';
import { adminLabels } from './en/metadata.js';
import { readTimezoneRequest, validTimezoneSession, appOrigin } from './features/timezone.js';
import { screen, sections } from './views.js';
import { first, load, save, saveAwards } from './storage.js';
import { achievements } from './calculations.js';
import { accessList, allowed, message, telegram } from './telegram.js';
import { tick, deliverOutbox } from './scheduler.js';
import { FRESH } from './schedule.js';

const encoder = new TextEncoder();
const empty = () => new Response(null, { status: 204 });
const windows = new Map();

export async function authenticated(request, secret) {
  if (!secret) return false;
  const supplied = request.headers.get('X-Telegram-Bot-Api-Secret-Token') ?? '';
  const [a, b] = await Promise.all([supplied, secret].map(async s => new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(s)))));
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
async function subjectFor(id, secret) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const bytes = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(String(id))));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

async function parseUpdate(request) {
  if (!request.body) return null;
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let size = 0, body = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 32_768) {
      await reader.cancel();
      return null;
    }
    body += decoder.decode(value, { stream: true });
  }
  try { return JSON.parse(body + decoder.decode()); } catch { return null; }
}

function extract(update) {
  const cb = update?.callback_query;
  const msg = cb?.message ?? update?.message;
  const id = msg?.chat?.id;
  const from = cb?.from ?? msg?.from;
  const updateId = update?.update_id;
  if (msg?.chat?.type !== 'private' || !Number.isSafeInteger(id) || id <= 0 || id !== from?.id ||
      !Number.isSafeInteger(updateId) || updateId < 0 || from.is_bot) return null;
  const text = !cb && typeof msg.text === 'string' && msg.text.length <= 4096 ? msg.text.trim() : undefined;
  const callback = cb && typeof cb.data === 'string' && encoder.encode(cb.data).length <= 64 ? cb.data : undefined;
  const unsupported = !cb && !text && ['photo','sticker','video','voice','audio','document','animation','video_note','contact','location'].some(key => msg[key] != null);
  if (!text && !callback && !unsupported) return null;
  return { id, updateId, text, callback, unsupported, callbackId: cb?.id, languageCode: from.language_code };
}

function limited(id, now) {
  const slot = Math.floor(now / 10_000), old = windows.get(id);
  if (windows.size >= 2048) windows.clear();
  const count = old?.slot === slot ? old.count + 1 : 1;
  windows.set(id, { slot, count });
  return count > 24;
}

function payloads(id, response, language = 'ru') {
  if (!response) return [];
  const keyboard = response.keyboard && {
    keyboard: localeViews(language).sections.map(row => row.map(([text]) => ({ text }))),
    resize_keyboard: true, is_persistent: true
  };
  const list = [message(id, { ...response, keyboard })];
  if (response.followup) list.push(message(id, response.followup));
  return list;
}

export async function webhook(request, env, now = Date.now(), api = telegram) {
  if (!await authenticated(request, env.WEBHOOK_SECRET)) return new Response(null, { status: 403 });
  const input = extract(await parseUpdate(request));
  if (!input || !allowed(env, input.id) || !env.TELEGRAM_TOKEN) return empty();
  if (!['n:physical', 'n:emergency', 'n:help', 'n:care'].includes(input.callback) && input.text !== '/help' && limited(input.id, now)) return empty();
  if (/^\/admin(?:@[A-Za-z0-9_]+)?$/.test(input.text ?? '')) {
    const owner = env.OWNER_CHAT_ID ?? (env.CLOSED_TEST === '1' && env.OWNER_IS_CLOSED_CHAT === '1' ? env.ALLOWED_CHAT_IDS.trim() : null);
    if (owner !== String(input.id)) return empty();
    const counts = await first(env.DB, `WITH profiles AS (
      SELECT id,CASE WHEN json_valid(profile) THEN profile END AS profile,CASE WHEN json_valid(profile) THEN json_extract(profile,'$.frequency') END AS frequency FROM users
    ) SELECT count(*) AS total, count(profile) AS registered,
      count(*) FILTER (WHERE frequency IN ('daily','selected','weekly','milestones')) AS subscribed,
      count(*) FILTER (WHERE frequency IN ('daily','selected','weekly','milestones')
        AND (? IS NULL OR instr(',' || ? || ',', ',' || id || ',')>0)
        AND EXISTS(SELECT 1 FROM abstinence_intervals WHERE user_id=profiles.id AND end IS NULL)
        AND EXISTS(SELECT 1 FROM delivery_jobs WHERE user_id=profiles.id AND slot>=?)
        AND (frequency NOT IN ('weekly','selected') OR (
          json_type(profile,'$.weekdays')='array' AND json_array_length(profile,'$.weekdays')>0
          AND NOT EXISTS(SELECT 1 FROM json_each(profile,'$.weekdays') WHERE type!='integer' OR value NOT BETWEEN 1 AND 7)
        ))) AS eligible FROM profiles`,
    accessList(env)?.join(',') ?? null, accessList(env)?.join(',') ?? null,
    now - FRESH);
    const { total, registered, subscribed, eligible } = counts;
    const text = ['📊 **Статистика бота**', '👥 Пользователей в базе: ' + total,
      '✅ Завершили регистрацию: ' + registered, '🔔 Включили уведомления: ' + subscribed,
      '📨 Могут получать автоматические отчёты: ' + eligible];
    if (registered >= 200) text.push('Пора проверить пропускную способность рассылки.');
    const saved=await first(env.DB,'SELECT language,language_manual FROM users WHERE id=?',input.id);
    const english=resolveLanguage(input.languageCode,saved?.language,saved?.language_manual===1)==='en';
    const lines=english?[adminLabels[0],adminLabels[1]+total,adminLabels[2]+registered,adminLabels[3]+subscribed,adminLabels[4]+eligible,...(registered>=200?[adminLabels[5]]:[])]:text;
    await api(env, 'sendMessage', message(input.id, screen(lines.join('\n')))).catch(() => {});
    return empty();
  }
  const subject = await subjectFor(input.id, env.WEBHOOK_SECRET);
  let response, queued = [], deleted = false, language = 'ru';
  for (let attempt = 0; attempt < 5; attempt++) {
    const state = await load(env.DB, input.id, input.updateId, subject, now);
    if (state.duplicate || (input.unsupported && !state.fsm.step)) return empty();
    response = localizedDialog(state, input, now, env);
    language = state.language;
    if (response.accrueAwards && state.profile && !state.timelineChanged) {
      saveAwards(state, input.id, achievements(state.intervals, now));
    }
    const outbox = state.deleted ? [] : payloads(input.id, response, language);
    try {
      queued = await save(env.DB, input.id, state, input.updateId, subject, now, outbox);
      deleted = Boolean(state.deleted);
      break;
    } catch (error) {
      if (attempt === 4 || !/constraint failed/i.test(String(error))) return new Response(null, { status: 503 });
      response = null;
    }
  }
  if (response) {
    const ack = input.callbackId ? api(env, 'answerCallbackQuery', { callback_query_id: input.callbackId }).catch(() => {}) : null;
    if (deleted) {
      for (const body of payloads(input.id, response, language)) {
        try { await api(env, 'sendMessage', body); } catch {}
      }
    } else {
      for (const row of queued) {
        try {
          if (await deliverOutbox(env, row, now, api) !== 'sent') break;
        } catch {
          // The reply stays queued in delivery_outbox for Cron recovery.
          break;
        }
      }
    }
    await ack;
  }
  return empty();
}

export async function timezoneConfirmation(request,env,now=Date.now(),api=telegram){
  const mini=await readTimezoneRequest(request,env,now);
  if(!mini||!allowed(env,mini.id)||!env.WEBHOOK_SECRET)return new Response(null,{status:403});
  const subject=await subjectFor(mini.id,env.WEBHOOK_SECRET);
  // Negative IDs are reserved for authenticated Mini App actions, never webhook updates.
  const updateId=-(Number.parseInt(mini.nonce.slice(0,13),16)+2);
  let queued;
  for(let attempt=0;attempt<5;attempt++){
    const state=await load(env.DB,mini.id,updateId,subject,now);
    if(state.duplicate)return new Response(null,{status:409});
    if(!state.user||state.profileInvalid||state.fsmInvalid||!validTimezoneSession(state.fsm,state.profile,mini,now))return new Response(null,{status:409});
    const response=localizedTimezone(state,mini,mini.id,now,env);
    try{
      queued=await save(env.DB,mini.id,state,updateId,subject,now,payloads(mini.id,response,state.language));
      break;
    }catch(error){
      if(attempt===4||!/constraint failed/i.test(String(error)))return new Response(null,{status:503});
    }
  }
  for(const row of queued??[]){
    try{if(await deliverOutbox(env,row,now,api)!=='sent')break;}catch{break;}
  }
  return empty();
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if(pathname==='/api/timezone'&&request.method==='POST'){
      try{return await timezoneConfirmation(request,env);}catch{return new Response(null,{status:503});}
    }
    if(/^\/timezone\/(?:index\.html|app\.js|style\.css)?$/.test(pathname)&&request.method==='GET'&&appOrigin(env)&&env.ASSETS){
      return env.ASSETS.fetch(request);
    }
    if (pathname === '/health' && request.method === 'GET') {
      if (env.CLOSED_TEST === '1' && !await authenticated(request, env.WEBHOOK_SECRET)) {
        return new Response(null, { status: 404 });
      }
      const release = /^[a-f0-9]{40}$/.test(env.RELEASE_SHA ?? '') ? env.RELEASE_SHA : undefined;
      return Response.json({ ok: true, ...(release ? { release } : {}) });
    }
    if (pathname === '/telegram/webhook' && request.method === 'POST') {
      try { return await webhook(request, env); } catch { return new Response(null, { status: 503 }); }
    }
    return new Response(null, { status: 404 });
  },
  async scheduled(event, env) {
    await tick(env, Date.now());
  }
};
