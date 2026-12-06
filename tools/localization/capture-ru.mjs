import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { Miniflare } from 'miniflare';
import { webhook } from '../../src/worker.js';
import { tick } from '../../src/scheduler.js';
import { load } from '../../src/storage.js';
import { view, report } from '../../src/views.js';
import { message } from '../../src/telegram.js';

const now = Date.parse('2026-03-10T08:00Z');
const id = 991001, secret = 'local-synthetic-only';
const mf = new Miniflare({workers:[{config:{name:'test',compatibilityDate:'2026-11-23',manifest:{mainModule:'main.js',modules:{'main.js':{type:'esm',contents:'export default {fetch(){return new Response()}}'}}},env:{DB:{type:'d1',name:'synthetic'}}}}]});
const records = [];
let last, seq=1000, clock=now;
try {
  const DB = await mf.getD1Database('DB');
  for(const name of ['0001_initial.sql','0002_habit_drink.sql','0003_delivery_outbox.sql']){
    const sql = await readFile(new URL('../../migrations/'+name,import.meta.url),'utf8');
    await DB.batch(sql.split(';').map(s=>s.trim()).filter(Boolean).map(s=>DB.prepare(s)));
  }
  const env={DB,WEBHOOK_SECRET:secret,TELEGRAM_TOKEN:'local-stub',ALLOWED_CHAT_IDS:String(id),OWNER_CHAT_ID:String(id)};
  const api=async(_env,method,body)=>{records.at(-1).calls.push({method,body});if(method==='sendMessage')last=body;return {};};
  async function send(label,value){
    const chat={id,type:'private'},from={id,language_code:'ru'};
    const update=typeof value==='string'?{message:{chat,from,text:value}}:{callback_query:{id:String(seq),message:{chat},from,data:value.callback}};
    records.push({label,update,calls:[]});
    const r=await webhook(new Request('https://local/telegram/webhook',{method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':secret},body:JSON.stringify({update_id:seq++,...update})}),env,clock+=1000,api);
    assert.equal(r.status,204);
  }
  const nav=route=>send(route,{callback:'n:'+route});
  async function press(label){
    const b=last?.reply_markup?.inline_keyboard?.flat().find(b=>b.text===label);
    assert.ok(b,'Missing button: '+label+' in '+last?.text);
    await send(label,{callback:b.callback_data});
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
  for(const route of ['progress','recovery','life','awards','settings','habitSettings','goalSettings','notifications','aboutSettings','history','craving','physical','emergency','care.help','menu']){
    await nav(route);
  }
  await send('manual report','/morning');
  await send('admin','/admin');
  const state=await load(DB,id);
  assert.ok(state.profile);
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
  records.push({label:'automatic report rendering',calls:[{method:'sendMessage',body:message(id,report(updated,clock,id,'2026-03-10',{automatic:true}))}]});
  records.push({label:'cron',calls:[]});
  await tick(env,clock,api);
  await writeFile('runtime-ru.json',JSON.stringify({control:'a39dde27a59514bb1604a8b726fc6afb7bedd2c1',status:'complete',records},null,2)+'\n');
} catch(error){
  await writeFile('runtime-ru.json',JSON.stringify({control:'a39dde27a59514bb1604a8b726fc6afb7bedd2c1',status:'incomplete',error:String(error),records},null,2)+'\n');
  throw error;
} finally {await mf.dispose();}
