import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const read=p=>JSON.parse(readFileSync(p,'utf8'));
const baseline=read(process.argv[2]??'runtime-original.json'),ru=read('runtime-ru.json'),en=read('runtime-en.json');
for(const data of [baseline,ru,en])assert.equal(data.status,'complete');
const languageButtons=new Set(['n:language','n:language.ru','n:language.en']);
const support='https://yoomoney.ru/fundraise/1M015GU75OA.261205';
function normalize(data,english=false){
  const copy=structuredClone(data.records);
  const names=new Map();
  function normalizeString(s){
    // UUIDs and the original 12-character FSM tokens are nondeterministic.
    return s.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\b[0-9a-f]{8}-[0-9a-f]{3}(?=:)/gi,x=>{
      if(!names.has(x))names.set(x,'<random-'+names.size+'>');return names.get(x);
    });
  }
  function visit(o){
    if(typeof o==='string')return normalizeString(o);
    if(Array.isArray(o))return o.map(visit);
    if(o&&typeof o==='object'){
      if(o.reply_markup?.inline_keyboard){
        o.reply_markup.inline_keyboard=o.reply_markup.inline_keyboard.map(row=>row.filter(b=>!languageButtons.has(b.callback_data)&&b.url!==support&&!b.web_app)).filter(row=>row.length);
      }
      if(english&&o.method==='sendMessage'){
        o.body.text='<translated>';
        for(const row of o.body.reply_markup?.inline_keyboard??o.body.reply_markup?.keyboard??[])for(const b of row)b.text='<translated>';
      }
      if(english&&o.update?.message?.from)o.update.message.from.language_code='<locale>';
      if(english&&o.update?.callback_query?.from)o.update.callback_query.from.language_code='<locale>';
      return Object.fromEntries(Object.entries(o).map(([k,v])=>[k,visit(v)]));
    }return o;
  }
  return visit(copy);
}
const original=normalize(baseline),current=normalize(ru);
assert.deepEqual(current,original,'Original RU payloads must remain byte-equivalent apart from random IDs and approved new buttons');
assert.deepEqual(normalize(en,true),normalize(ru,true),'EN/RU runtime structure differs');
console.log('Russian runtime parity: '+current.length+' cases; English structural parity: '+en.records.length+' cases.');
