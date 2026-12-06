import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { Miniflare } from 'miniflare';
import { webhook } from '../../src/worker.js';
import { tick } from '../../src/scheduler.js';
import { load } from '../../src/storage.js';
import * as ru from '../../src/views.js';
import * as en from '../../src/en/views.js';
const english=process.argv.includes('--en');
const {view,report,sections}=english?en:ru;
const catalog=JSON.parse(await readFile(new URL('./registry-en.json',import.meta.url),'utf8'));
const labels=new Map(catalog.entries.map(e=>[e.original_ru,e.translation_template_en]));
const labelFor=value=>english?(labels.get(value)??value):value;
import { ideas, cravings } from '../../content/ideas.js';
import { recoveryFacts, recoveryStages, healthRotation, sources } from '../../content/facts.js';
import { DAY, today } from '../../src/time.js';
import { message } from '../../src/telegram.js';

const now = Date.parse('2026-03-10T08:00Z');
const id = 991001, secret = 'local-synthetic-only';
const mf = new Miniflare({workers:[{config:{name:'test',compatibilityDate:'2026-11-23',manifest:{mainModule:'main.js',modules:{'main.js':{type:'esm',contents:'export default {fetch(){return new Response()}}'}}},env:{DB:{type:'d1',name:'synthetic'}}}}]});
const records = [];
let last, seq=1000, clock=now;
try {
  const DB = await mf.getD1Database('DB');
  for(const name of ['0001_initial.sql','0002_habit_drink.sql','0003_delivery_outbox.sql','0004_user_language.sql']){
    const sql = await readFile(new URL('../../migrations/'+name,import.meta.url),'utf8');
    await DB.batch(sql.split(';').map(s=>s.trim()).filter(Boolean).map(s=>DB.prepare(s)));
  }
  const env={DB,WEBHOOK_SECRET:secret,TELEGRAM_TOKEN:'local-stub',ALLOWED_CHAT_IDS:[id,id+1,id+2,id+3].join(','),OWNER_CHAT_ID:String(id)};
  const api=async(_env,method,body)=>{records.at(-1).calls.push({method,body});if(method==='sendMessage')last=body;return {};};
  async function send(label,value,uid=id){
    const chat={id:uid,type:'private'},from={id:uid,language_code:english?'en-US':'ru'};
    const update=typeof value==='string'?{message:{chat,from,text:value}}:{callback_query:{id:String(seq),message:{chat},from,data:value.callback}};
    records.push({label,update,calls:[]});
    const r=await webhook(new Request('https://local/telegram/webhook',{method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':secret},body:JSON.stringify({update_id:seq++,...update})}),env,clock+=1000,api);
    assert.equal(r.status,204);
  }
  const nav=(route,uid=id)=>send(route,{callback:'n:'+route},uid);
  async function press(label,uid=id){
    const b=last?.reply_markup?.inline_keyboard?.flat().find(b=>b.text===labelFor(label));
    assert.ok(b,'Missing button: '+label+' in '+last?.text);
    await send(label,{callback:b.callback_data},uid);
  }
  await send('welcome','/start');
  await send('help','/help');
  await send('privacy','/privacy');
  await send('restart','/start');
  await press('☀️ Начать');
  await press('Симптомов сейчас нет');
  await press('Нет');
  await press('Другой город');
  await send('invalid zone','Not_A_Zone');
  await send('UTC','UTC');
  await press('Подтвердить');
  await press('Указать дату и время');
  await send('date','01.03.2026');
  await send('time','07:00');
  await nav('edit.habit');
  await press('💰 Только деньги');
  await press('За неделю');
  await send('weekly budget','1 400,00 ₽');
  await press('✅ Сохранить');
  await nav('episode');
  await press('Эпизод продолжается');
  await press('Помню только дату');
  await send('episode date','2026-03-08');
  await press('Подтвердить');
  await nav('episode');
  await press('Указать дату и время');
  await send('episode end','2026-03-09 07:00');
  await press('Симптомов сейчас нет');
  await press('Нет');
  await press('Подтвердить');
  for(const route of ['progress','recovery','life','awards','settings','habitSettings','goalSettings','notifications','aboutSettings','history','craving','physical','emergency','care.help','menu']){
    await nav(route);
  }
  await send('manual report','/morning');
  await send('admin','/admin');
  const state=await load(DB,id);
  assert.ok(state.profile);
  assert.ok(state.episodes.length && state.habits.length && state.intervals.length && state.awards.size,'Nonempty historical data required');
  const oldHistoryZone=state.profile.historyZone;
  const before=JSON.stringify({intervals:state.intervals,episodes:state.episodes,habits:state.habits,awards:[...state.awards]});
  await nav('edit.zone');
  await press('Другой город');
  await send('Berlin','Europe/Berlin');
  await press('Подтвердить');
  const updated=await load(DB,id);
  assert.equal(updated.profile.historyZone,oldHistoryZone);
  assert.equal(updated.profile.zone,'Europe/Berlin');
  assert.equal(JSON.stringify({intervals:updated.intervals,episodes:updated.episodes,habits:updated.habits,awards:[...updated.awards]}),before);
  // Actual Cron delivery using the current scheduler and a local D1 job.
  await nav('edit.subscribe');
  await press('08:00');
  const scheduled=await load(DB,id);
  assert.ok(scheduled.job);
  records.push({label:'cron delivery',calls:[]});
  await tick(env,scheduled.job.slot,api);
  assert.ok(records.at(-1).calls.some(c=>c.method==='sendMessage'),'Expected actual scheduled report');

  // Capture the medical registration branches with isolated synthetic users.
  for(const [uid,choice] of [[id+1,'Есть симптомы'],[id+2,'Не знаю'],[id+3,'Да']]){
    await send('medical start','/start',uid);
    await press('☀️ Начать',uid);
    if(choice==='Да')await press('Симптомов сейчас нет',uid);
    await press(choice,uid);
    await nav('emergency',uid);
    await nav('resume',uid);
  }

  // Capture every displayed idea, craving tip, stage and visible evidence card.
  // These are actual original view/report function calls, not hand-written translations.
  function render(label,screen,uid=id){
    const keyboard=screen.keyboard&&{keyboard:sections.map(row=>row.map(([text])=>({text}))),resize_keyboard:true,is_persistent:true};
    records.push({label,kind:'render',calls:[{method:'sendMessage',body:message(uid,{...screen,keyboard})}]});
  }
  for(const route of ['details','metrics','periods','stages.0','stages.1','method','formulas','method.health','method.recovery','relief','drinkNames','morning.preview']){
    render(route,view(route,updated,clock,id));
  }
  for(let i=0;i<ideas.length;i++)render('life.all.'+i,view('life.all.'+i,updated,clock,id));
  for(const [cause,tips] of Object.entries(cravings))for(let i=0;i<tips.length;i++)render('crave.'+cause+'.'+i,view('crave.'+cause+'.'+i,updated,clock,id));
  for(const [i,stage] of recoveryStages.entries())render('stage.'+stage.id,view('stage.'+stage.id+'.'+Math.floor(i/3),updated,clock,id));
  for(const [section,facts] of [['recovery',recoveryFacts],['health',healthRotation]]){
    for(const fact of facts)render('evidence.'+fact.id+'.'+section,view('evidence.'+fact.id+'.'+section,updated,clock,id));
    for(let i=0;i<Math.ceil(facts.length/5);i++)render('sources.'+section+'.'+i,view('sources.'+section+'.'+i,updated,clock,id));
  }
  for(let i=0;i<Math.ceil(Object.keys(sources).length/5);i++)render('sources.method.'+i,view('sources.method.'+i,updated,clock,id));
  for(const days of [0,1,7,14,30,60,90,180,365,730,1095,1825]){
    const at=updated.intervals.at(-1).start+days*DAY;
    render('recovery '+days+' days',view('recovery',updated,at,id));
    render('awards '+days+' days',view('awards',updated,at,id));
  }
  for(const content of ['both','fact','idea','numbers'])for(const medicalHold of [false,true])for(const privatePush of [false,true]){
    const variant=structuredClone(updated);
    variant.profile={...variant.profile,content,medicalHold,privatePush};
    render('report '+content+' risk='+medicalHold+' neutral='+privatePush,report(variant,clock,id,today(clock,variant.profile.zone),{automatic:true}));
  }
  await send('delete prompt','/delete');
  await press('Удалить данные');
  const deleted=await load(DB,id);
  assert.ok(!deleted.profile && !deleted.episodes.length && !deleted.habits.length && !deleted.intervals.length && !deleted.awards.size);
  if(english)for(const record of records)for(const call of record.calls){
    if(call.method!=='sendMessage')continue;
    const body=call.body;
    const texts=[body.text,...(body.reply_markup?.inline_keyboard??body.reply_markup?.keyboard??[]).flat().map(b=>b.text)];
    for(const text of texts)assert.ok(!/[А-Яа-яЁё]/.test(text),record.label+' untranslated: '+text);
  }
  console.log('Captured '+records.length+' '+(english?'English':'Russian')+' runtime cases, including all '+ideas.length+' ideas and '+Object.values(cravings).flat().length+' craving tips.');
  await writeFile(english?'runtime-en.json':'runtime-ru.json',JSON.stringify({control:'a39dde27a59514bb1604a8b726fc6afb7bedd2c1',status:'complete',records},null,2)+'\n');
} catch(error){
  await writeFile(english?'runtime-en.json':'runtime-ru.json',JSON.stringify({control:'a39dde27a59514bb1604a8b726fc6afb7bedd2c1',status:'incomplete',error:String(error),records},null,2)+'\n');
  throw error;
} finally {await mf.dispose();}
