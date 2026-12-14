import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test,before,after} from 'node:test';
import {Miniflare} from 'miniflare';
import {webhook,timezoneConfirmation} from '../src/worker.js';
import {tick} from '../src/scheduler.js';
import {load} from '../src/storage.js';
import {resolveLanguage} from '../src/locale.js';
import {duration,view} from '../src/en/views.js';
import {zoneLabel} from '../src/en/time.js';
import {TelegramError} from '../src/telegram.js';
import * as ruFacts from '../content/facts.js';
import * as enFacts from '../src/en/content/facts.js';
import * as ruIdeas from '../content/ideas.js';
import * as enIdeas from '../src/en/content/ideas.js';
import {awardCatalog as ruAwards} from '../content/achievements.js';
import {awardCatalog as enAwards} from '../src/en/content/achievements.js';
import * as ruSafety from '../src/safety.js';
import * as enSafety from '../src/en/safety.js';

const now=Date.parse('2026-03-10T08:00:00Z'),origin='https://local.example';
const token='synthetic-token',secret='synthetic-secret';
let mf,DB,seq=200000;
before(async()=>{
  mf=new Miniflare({workers:[{config:{name:'locale-test',compatibilityDate:'2026-11-23',manifest:{mainModule:'main.js',modules:{'main.js':{type:'esm',contents:'export default {fetch(){return new Response()}}'}}},env:{DB:{type:'d1',name:'synthetic-locale'}}}}]});
  DB=await mf.getD1Database('DB');
  for(const name of ['0001_initial.sql','0002_habit_drink.sql','0003_delivery_outbox.sql']){
    const sql=await readFile(new URL('../migrations/'+name,import.meta.url),'utf8');
    await DB.batch(sql.split(';').map(s=>s.trim()).filter(Boolean).map(s=>DB.prepare(s)));
  }
  await DB.prepare("INSERT INTO users(id,generation,fsm,neutral,profile) VALUES(900099,'legacy','{}',1,?)").bind(JSON.stringify({zone:'UTC',historyZone:'UTC',medicalHold:true,frequency:'off'})).run();
  await DB.prepare("INSERT INTO abstinence_intervals(user_id,start,end,precision) VALUES(900099,1000,NULL,'minute')").run();
  await DB.prepare("INSERT INTO achievements(user_id,days) VALUES(900099,1)").run();
  await DB.prepare("INSERT INTO delivery_outbox(user_id,update_id,sequence,body,status,due_at,attempts,created_at) VALUES(900099,42,0,?,'retry',1000,1,1000)").bind(JSON.stringify({chat_id:900099,text:'Твой отчёт готов'})).run();
  const sql=await readFile(new URL('../migrations/0004_user_language.sql',import.meta.url),'utf8');
  await DB.batch(sql.split(';').map(s=>s.trim()).filter(Boolean).map(s=>DB.prepare(s)));
});
after(async()=>mf?.dispose());
function env(id){return {DB,WEBHOOK_SECRET:secret,TELEGRAM_TOKEN:token,ALLOWED_CHAT_IDS:String(id),OWNER_CHAT_ID:String(id),TIMEZONE_MINI_APP:'1',WORKER_ORIGIN:origin};}
function session(id,lang='en-US'){
  let last,clock=now,calls=[];
  async function send(input,options={}){
    const from={id,language_code:options.lang??lang},chat={id,type:'private'};
    const update=typeof input==='string'?{message:{from,chat,text:input}}:{callback_query:{id:String(seq),from,message:{chat},data:input.callback}};
    calls=[];
    const request=new Request(origin+'/telegram/webhook',{method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':secret},body:JSON.stringify({update_id:options.updateId??seq++,...update})});
    const result=await webhook(request,env(id),clock+=1000,async(_,method,body)=>{
      if(method==='sendMessage'){calls.push(body);last=body;if(options.fail)throw new TelegramError(429,60);}
      return {};
    });
    assert.equal(result.status,204);return calls;
  }
  const nav=route=>send({callback:'n:'+route});
  const buttons=()=>last?.reply_markup?.inline_keyboard?.flat()??[];
  const callback=label=>{const b=buttons().find(b=>typeof label==='string'?b.text===label:label.test(b.text));assert.ok(b,'missing '+label+' in '+last?.text);return b.callback_data;};
  const press=label=>send({callback:callback(label)});
  return {send,nav,press,callback,buttons,last:()=>last,clock:()=>clock,setLang:l=>{lang=l;}};
}
async function start(s){
  await s.send('/start');await s.press('☀️ Start');await s.press('No symptoms right now');await s.press('No');
}
async function register(s){
  await start(s);await s.press('Other city');await s.send('UTC');await s.press('Confirm');await s.press('Enter date and time');await s.send('2026-03-01');await s.send('07:00');
}
async function sign(id,at,t=token){
  const enc=new TextEncoder(),hmac=async(k,s)=>new Uint8Array(await crypto.subtle.sign('HMAC',await crypto.subtle.importKey('raw',typeof k==='string'?enc.encode(k):k,{name:'HMAC',hash:'SHA-256'},false,['sign']),enc.encode(s)));
  const p=new URLSearchParams({auth_date:String(Math.floor(at/1000)),user:JSON.stringify({id})});
  const check=[...p].sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>k+'='+v).join('\n');
  p.set('hash',[...await hmac(await hmac('WebAppData',t),check)].map(x=>x.toString(16).padStart(2,'0')).join(''));
  return p.toString();
}
function miniRequest(initData,nonce,zone,requestOrigin=origin){
  return new Request(origin+'/api/timezone',{method:'POST',headers:{Origin:requestOrigin,'Content-Type':'application/json'},body:JSON.stringify({initData,nonce,zone})});
}
const miniNonce=s=>new URL(s.buttons().find(b=>b.web_app).web_app.url).searchParams.get('nonce');
const history=s=>JSON.stringify({historyZone:s.profile.historyZone,intervals:s.intervals,episodes:s.episodes,habits:s.habits,awards:[...s.awards]});
test('Additive language migration and locale fallback',async()=>{
  const legacy=await load(DB,900099);
  assert.equal(legacy.user.language,'ru');assert.equal(legacy.user.language_manual,0);assert.equal(legacy.neutral,true);
  assert.deepEqual(legacy.profile,{zone:'UTC',historyZone:'UTC',medicalHold:true,frequency:'off'});
  assert.equal(legacy.intervals.length,1);assert.deepEqual([...legacy.awards],[1]);
  assert.equal(JSON.parse((await DB.prepare('SELECT body FROM delivery_outbox WHERE user_id=900099').first()).body).text,'Твой отчёт готов');
  assert.equal(resolveLanguage('en-GB','ru',false),'en');
  assert.equal(resolveLanguage('de','en',false),'ru');
  assert.equal(resolveLanguage(undefined,'en',false),'en');
  assert.equal(resolveLanguage('ru','en',true),'en');
});
test('English registration, old RU keyboard, persisted manual choice, settings support, admin and Cron',async()=>{
  const id=900001,s=session(id);
  await register(s);
  let state=await load(DB,id);assert.equal(state.user.language,'en');assert.equal(state.profile.historyZone,'UTC');
  await s.send('⚙️ Настройки');assert.match(s.last().text,/Settings/);
  assert.equal(s.buttons().find(b=>b.text==='❤️ Support the developer').url,'https://yoomoney.ru/fundraise/1M015GU75OA.261205');
  await s.nav('language');await s.press('Русский');
  s.setLang('en-US');await s.send('/start');
  assert.match(s.last().text,/Мой прогресс/);state=await load(DB,id);assert.equal(state.user.language,'ru');assert.equal(state.user.language_manual,1);
  await s.send('⚙️ Settings');assert.match(s.last().text,/Настройки/);assert.ok(s.buttons().some(b=>b.text==='❤️ Поддержать автора'));
  await s.nav('language');await s.press('English');
  s.setLang('ru');await s.send('/admin');assert.match(s.last().text,/Bot statistics/);
  await s.nav('edit.subscribe');await s.press('08:00');
  state=await load(DB,id);assert.ok(state.job);assert.equal(state.user.language,'en');
  const sent=[];await tick(env(id),state.job.slot,async(_,method,body)=>{if(method==='sendMessage')sent.push(body);});
  assert.ok(sent.some(b=>/Good morning/.test(b.text)));
});
test('Language switch keeps unfinished medical form and old callback IDs valid',async()=>{
  const id=900002,s=session(id);
  await s.send('/start');await s.press('☀️ Start');const old=s.callback('I have symptoms');
  const before=await load(DB,id);
  await s.nav('language');await s.press('Русский');
  const switched=await load(DB,id);assert.deepEqual(switched.fsm,before.fsm);
  await s.send({callback:old});
  const after=await load(DB,id);assert.equal(after.neutral,true);assert.match(s.last().text,/медицинской оценкой сегодня/);
});
test('Signed Mini App registration, replay rejection, edit and identical-zone preservation',async()=>{
  const id=900003,s=session(id);await start(s);
  let nonce=miniNonce(s),at=s.clock(),init=await sign(id,at);
  let messages=[];
  const api=async(_,method,body)=>{if(method==='sendMessage')messages.push(body);};
  assert.equal((await timezoneConfirmation(miniRequest(await sign(id,at,'wrong'),nonce,'Europe/Berlin'),env(id),at,api)).status,403);
  assert.equal((await timezoneConfirmation(miniRequest(init,nonce,'Europe/Berlin','https://evil.example'),env(id),at,api)).status,403);
  assert.equal((await timezoneConfirmation(miniRequest(init,nonce,'Invalid/Zone'),env(id),at,api)).status,403);
  assert.equal((await timezoneConfirmation(miniRequest(init,nonce,'Europe/Berlin'),env(id),at,api)).status,204);
  assert.match(messages.at(-1).text,/Start of a new life/);
  assert.equal((await timezoneConfirmation(miniRequest(init,nonce,'Europe/Berlin'),env(id),at,api)).status,409);
  await s.nav('resume');await s.press('Enter date and time');await s.send('2026-03-01');await s.send('07:00');
  let state=await load(DB,id);assert.equal(state.profile.zone,'Europe/Berlin');assert.equal(state.profile.historyZone,'Europe/Berlin');
  await s.nav('edit.habit');await s.press('💰 Money only');await s.press('Per week');await s.send('1 400,00 ₽');await s.press('✅ Save');
  await s.nav('edit.subscribe');await s.press('08:00');
  const before=await load(DB,id);
  await s.nav('edit.zone');nonce=miniNonce(s);at=s.clock();init=await sign(id,at);
  assert.equal((await timezoneConfirmation(miniRequest(init,nonce,'America/New_York'),env(id),at,api)).status,204);
  state=await load(DB,id);assert.equal(state.profile.zone,'America/New_York');assert.equal(history(state),history(before));
  const job=state.job,epoch=state.user.delivery_epoch;
  await s.nav('edit.zone');nonce=miniNonce(s);at=s.clock();init=await sign(id,at);
  assert.equal((await timezoneConfirmation(miniRequest(init,nonce,'America/New_York'),env(id),at,api)).status,204);
  state=await load(DB,id);assert.deepEqual(state.job,job);assert.equal(state.user.delivery_epoch,epoch);assert.equal(history(state),history(before));
});
test('Mini App expiry and stale session reject without changing data',async()=>{
  const id=900004,s=session(id);await start(s);
  const nonce=miniNonce(s),at=s.clock();
  assert.equal((await timezoneConfirmation(miniRequest(await sign(id,at),nonce,'UTC'),env(id),at+600001,async()=>{})).status,403);
  await s.send('/cancel');
  assert.equal((await timezoneConfirmation(miniRequest(await sign(id,s.clock()),nonce,'UTC'),env(id),s.clock(),async()=>{})).status,409);
});
test('English plural, ISO dates, city labels and mL/L input with unchanged habit calculation',async()=>{
  assert.equal(duration(25*3600000),'1 day 1 hour');assert.equal(duration(48*3600000),'2 days');
  assert.equal(zoneLabel('Europe/Berlin',now),'Berlin');
  const id=900005,s=session(id);await register(s);
  await s.nav('edit.habit');await s.press('📊 Full statistics');await s.press('Beer');await s.press('On weekends');await s.press('Other volume');await s.send('1.5 L');
  await s.press('5%');await s.send('1,200.50 RUB');await s.press('✅ Save');
  const state=await load(DB,id),row=state.habits.at(-1).items[0];
  assert.equal(row.ml,1500);assert.equal(row.abv,5);assert.equal(row.price,120050);assert.equal(row.portions,2);
  assert.match(view('history',state,now,id).text,/2026-03-01/);
});
test('Language change does not rewrite pending outbox payload or profile/history',async()=>{
  const id=900006,s=session(id);await register(s);
  await s.send('/morning',{fail:true});
  const queued=await DB.prepare("SELECT body,status FROM delivery_outbox WHERE user_id=? AND status='retry'").bind(id).first();
  assert.ok(queued);
  const before=await load(DB,id);await s.send({callback:'n:language.ru'});
  const after=await load(DB,id);assert.deepEqual(after.profile,before.profile);assert.equal(history(after),history(before));
  const still=await DB.prepare("SELECT body,status FROM delivery_outbox WHERE user_id=? AND status='retry'").bind(id).first();
  assert.deepEqual(still,queued);
});

test('English grouping and prefix currency do not silently reduce amounts',async()=>{
  const id=900007,s=session(id);await register(s);
  await s.nav('edit.habit');await s.press('💰 Money only');await s.press('Per week');await s.send('RUB 1,200');await s.press('✅ Save');
  let state=await load(DB,id);assert.equal(state.habits.at(-1).budget,120000);
  await s.nav('edit.habit');await s.press('📊 Full statistics');await s.press('Beer');await s.press('On weekends');await s.press('Other volume');await s.send('1,500 mL');
  await s.press('5%');await s.send('1,200 RUB');await s.press('✅ Save');
  state=await load(DB,id);const row=state.habits.at(-1).items[0];assert.equal(row.ml,1500);assert.equal(row.price,120000);
});
test('Parallel locale routing has no cross-user language leakage',async()=>{
  const a=session(900008,'en-GB'),b=session(900009,'ru');
  const [en,ru]=await Promise.all([a.send('/start'),b.send('/start')]);
  assert.match(en[0].text,/Happiness without alcohol/);assert.match(ru[0].text,/Счастье без алкоголя/);
  const [p,q]=await Promise.all([load(DB,900008),load(DB,900009)]);
  assert.equal(p.user.language,'en');assert.equal(q.user.language,'ru');
});
test('Mini App concurrent duplicate confirmation and cross-account nonce isolation',async()=>{
  const id=900010,s=session(id);await start(s);
  const nonce=miniNonce(s),at=s.clock(),init=await sign(id,at);
  const other=session(id+1);await start(other);
  const multi={...env(id),ALLOWED_CHAT_IDS:id+','+(id+1)};
  assert.equal((await timezoneConfirmation(miniRequest(await sign(id+1,at),nonce,'UTC'),multi,at,async()=>{})).status,409);
  const messages=[];
  const api=async(_,method,body)=>{if(method==='sendMessage')messages.push(body);};
  const out=await Promise.all([timezoneConfirmation(miniRequest(init,nonce,'UTC'),multi,at,api),timezoneConfirmation(miniRequest(init,nonce,'UTC'),multi,at,api)]);
  assert.deepEqual(out.map(r=>r.status).sort(),[204,409]);
  assert.equal(messages.length,1);
  const state=await load(DB,id);assert.equal(state.fsm.step,'date');assert.equal(state.fsm.zone,'UTC');
  assert.equal((await load(DB,id+1)).fsm.step,'zone');
});
test('Medical source IDs, review statuses, periods, rotations and safety predicates are identical',()=>{
  const nontext=({category,text,population,limitations,duration,evidence,...rest})=>rest;
  for(const key of ['facts','recoveryFacts','healthRotation','safeHealthRotation']){
    assert.deepEqual(enFacts[key].map(nontext),ruFacts[key].map(nontext),key);
  }
  assert.deepEqual(Object.keys(enFacts.sources),Object.keys(ruFacts.sources));
  for(const key of Object.keys(ruFacts.sources))assert.equal(enFacts.sources[key][2],ruFacts.sources[key][2],key);
  const stage=({title,shortTitle,summary,...rest})=>rest;
  assert.deepEqual(enFacts.recoveryStages.map(stage),ruFacts.recoveryStages.map(stage));
  const period=([min,_,ids,horizon])=>[min,ids,horizon?.targetDays??null];
  assert.deepEqual(enFacts.recoveryPeriods.map(period),ruFacts.recoveryPeriods.map(period));
  assert.deepEqual(enIdeas.ideas.map(({text,...row})=>row),ruIdeas.ideas.map(({text,...row})=>row));
  assert.deepEqual(enIdeas.supportiveIdeas.map(x=>x.id),ruIdeas.supportiveIdeas.map(x=>x.id));
  assert.deepEqual(Object.entries(enIdeas.cravings).map(([k,v])=>[k,v.length]),Object.entries(ruIdeas.cravings).map(([k,v])=>[k,v.length]));
  assert.deepEqual(Object.keys(enAwards),Object.keys(ruAwards));
  for(const key of Object.keys(ruAwards))assert.equal(enAwards[key][0],ruAwards[key][0]);
  for(const profile of [null,{}, {medicalHold:true},{medicalHold:false},{trackingPaused:true},{trackingPaused:false}]){
    for(const neutral of [false,true])assert.equal(enSafety.hasMedicalRisk({profile,neutral}),ruSafety.hasMedicalRisk({profile,neutral}));
  }
  assert.match(enSafety.symptoms,/seizures, hallucinations, severe confusion or sudden deterioration/);
  assert.match(enSafety.symptoms,/\*\*medical assessment is needed today\*\*/);
  assert.match(enSafety.emergencyNumbers,/112 or 103/);
  assert.match(enSafety.risk,/call an ambulance immediately/);
  assert.match(enSafety.emergency,/\*\*Call an ambulance immediately\*\*/);
  assert.doesNotMatch(ruSafety.privacy,/Закрытая тестовая версия/);
  assert.match(ruSafety.privacy,/Cloudflare D1/);
  assert.match(ruSafety.privacy,/отдельные отметки о необходимости учитывать возможные риски/i);
  assert.match(ruSafety.privacy,/\n\nНа экране блокировки/);
  assert.doesNotMatch(ruSafety.privacy,/medicalHold\/neutral/);
  assert.doesNotMatch(enSafety.privacy,/Closed test version/);
  assert.doesNotMatch(enSafety.privacy,/Закрытая тестовая версия/);
  assert.match(enSafety.privacy,/Cloudflare D1/);
  assert.match(enSafety.privacy,/A safety-related note may be saved/);
  assert.match(enSafety.privacy,/\n\nOn the lock screen/);
  assert.doesNotMatch(enSafety.privacy,/medicalHold\/neutral/);
});
