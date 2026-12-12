import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {dirname} from 'node:path';
import assert from 'node:assert/strict';
const base='a39dde27a59514bb1604a8b726fc6afb7bedd2c1';
const targets=["src/dialogs.js","src/views.js","src/habit-dialog.js","src/habits.js","src/time.js","src/safety.js","content/facts.js","content/ideas.js","content/achievements.js"];
function replace(s,a,b){if(s.split(a).length!==2)throw Error("Expected unique: "+a);return s.replace(a,()=>b);}
function adapt(p,s){
 if(p.startsWith("src/"))s=s.replaceAll("'../content/","'./content/").replace(/from '\.\/(history|storage|calculations|schedule)\.js'/g,"from '../$1.js'");
 if(p==="src/dialogs.js"){
   s=replace(s,"export function dialog(","export { chooseZone };\nexport function dialog(");
   s=replace(s,"14.11.2026.","2026-11-14.");
 }
 if(p==="src/views.js"){
   s=s.replaceAll("Intl.NumberFormat('ru'","Intl.NumberFormat('en'").replaceAll("Intl.PluralRules('ru'","Intl.PluralRules('en'");
   s=replace(s,'const glasses = { one: "glass", few: "glasses", many: "glasses" };',"const glasses = { one: 'glass', other: 'glasses' };");
   s=replace(s,"' ' + glasses[plurals.select(count)] + ' ' + name","' ' + glasses[plurals.select(count)] + ' of ' + name");
   s=replace(s,"word + ' ' + name","word + ' of ' + name");
   s=replace(s,"(name ? ' ' + name : '') + serving","(name ? ' of ' + name : '') + serving");
   s=replace(s,"+ ' ' + name + '**';","+ ' of ' + name + '**';");
   s=replace(s,'brandy: "brandy"','brandy: "cognac"');
   s=replace(s,'other: "other drink"','other: "another drink"');
 }
 if(p==="src/habit-dialog.js"){
   s=replace(s,"const decimalText = value => String(value).replace('.', ',');","const decimalText = value => String(value);");
   s=replace(s,'const unit = Number.isInteger(count) && count % 10 >= 2 && count % 10 <= 4 && (count % 100 < 12 || count % 100 > 14) ? " times" : " times";',"const unit = count === 1 ? ' time' : ' times';");
   s=replace(s,String.raw`/(?:^|\s|\d)л$/i.test(value) && !/мл$/i.test(value)`,String.raw`/(?:^|\s|\d)[lл]$/i.test(value) && !/(?:ml|мл)$/i.test(value)`);
   s=replace(s,String.raw`/\s*(?:мл|л)$/i`,String.raw`/\s*(?:ml|мл|l|л)$/i`);
   // English number formatting is handled without touching shared decimal arithmetic.
   s=replace(s,"const suffix = /",String.raw`value = value.replace(/^(\d{1,3}(?:,\d{3})+)(?=\.\d{1,2}(?:\s|[₽$€£]|[A-Za-z]|$))/, x=>x.replaceAll(',', ''));`+"\n  const suffix = /");
   s=replace(s,"const money = (value, currency) => {\n  value = value.replace(/^(\\d{1,3}(?:,\\d{3})+)(?=\\.\\d{1,2}(?:\\s|[₽$€£]|[A-Za-z]|$))/, x=>x.replaceAll(',', ''));\n  const suffix = /(?:[₽$€£]|[A-Za-z]{3}|руб(?:\\.|лей)?)$/iu.exec(value)?.[0];\n  const aliases = { '$': 'USD', '€': 'EUR', '£': 'GBP' };\n  if (suffix && currencyCode(/^руб/i.test(suffix) ? 'RUB' : aliases[suffix] ?? suffix) !== currency) throw new Error('currency');\n  return minor(suffix ? value.slice(0, -suffix.length) : value, currency);\n};","// English grouping uses a comma and decimals use a dot. Keep unambiguous legacy Russian input.\nconst money = (value, currency) => {\n  const prefix = /^(?:[₽$€£]|[A-Za-z]{3})(?=\\s|\\d)/u.exec(value)?.[0];\n  const suffix = /(?:[₽$€£]|[A-Za-z]{3}|руб(?:\\.|лей)?)$/iu.exec(value)?.[0];\n  if (prefix && suffix) throw new Error('currency');\n  const marker = prefix ?? suffix;\n  const aliases = { '$': 'USD', '€': 'EUR', '£': 'GBP' };\n  if (marker && currencyCode(/^руб/i.test(marker) ? 'RUB' : aliases[marker] ?? marker) !== currency) throw new Error('currency');\n  let raw = (prefix ? value.slice(prefix.length) : suffix ? value.slice(0, -suffix.length) : value).trim();\n  if (/^[1-9]\\d{0,2}(?:,\\d{3})+(?:\\.\\d{1,4})?$/.test(raw)) {\n    // With a three-decimal currency a lone comma can be ambiguous: require an explicit decimal point.\n    if (!raw.includes('.') && raw.split(',').length === 2 && digits(currency) >= 3) throw new Error('number');\n    raw = raw.replaceAll(',', '');\n  }\n  return minor(raw, currency);\n};");
   s=replace(s,"currencyCode, decimal, drinkName","currencyCode, decimal, digits, drinkName");
   s=replace(s,"1 200,50.","1,200.50.");
   s=replace(s,"const value = input ?? action;\n        const liters = /(?:^|\\s|\\d)[lл]$/i.test(value) && !/(?:ml|мл)$/i.test(value);\n        const ml = decimal(value.replace(/\\s*(?:ml|мл|l|л)$/i, ''), 0.0001, liters ? 100 : 100_000).times(liters ? 1000 : 1);","const value = input ?? action;\n        const liters = /(?:^|\\s|\\d)[lл]$/i.test(value) && !/(?:ml|мл)$/i.test(value);\n        let raw = value.replace(/\\s*(?:ml|мл|l|л)$/i, '').trim();\n        if (!/[лм]/i.test(value) && /^[1-9]\\d{0,2}(?:,\\d{3})+(?:\\.\\d{1,4})?$/.test(raw)) raw = raw.replaceAll(',', '');\n        const ml = decimal(raw, 0.0001, liters ? 100 : 100_000).times(liters ? 1000 : 1);");
 }
 if(p==="src/habits.js"){
   s=s.replaceAll("Intl.NumberFormat('ru'","Intl.NumberFormat('en'");
   s=replace(s,'brandy: ["Brandy"','brandy: ["Cognac"');
 }
 if(p==="src/time.js"){
   s=s.replaceAll("Intl.DateTimeFormat('ru'","Intl.DateTimeFormat('en'");
   s=replace(s,"export const displayDay = iso => iso.split('-').reverse().join('.');","export const displayDay = iso => iso;");
   s=replace(s,"export function cityZone(value) {","import { cityZone as russianCityZone } from '../time.js';\nexport function cityZone(value) {");
   s=replace(s,"return zoneName(value.toUpperCase() === 'UTC' ? 'UTC' : value);","try{return zoneName(value.toUpperCase() === 'UTC' ? 'UTC' : value);}catch{return russianCityZone(value);}");
 }
 return s;
}
function generate(p,source,en){
 const edits=new Map();
 for(const entry of en.entries.filter(e=>e.file===p))for(const loc of entry.locations){
   if(!edits.has(loc.line))edits.set(loc.line,[]);
   edits.get(loc.line).push({column:loc.column,raw:entry.source_literal,value:entry.translation_template_en});
 }
 let s=source.split("\n").map((line,i)=>{
   for(const e of (edits.get(i+1)||[]).sort((a,b)=>b.column-a.column)){
      const at=e.column-1;if(line.slice(at,at+e.raw.length)!==e.raw)throw Error(p+':'+(i+1));
      line=line.slice(0,at)+JSON.stringify(e.value)+line.slice(at+e.raw.length);
   }return line;
 }).join("\n");
 return "// Generated by tools/localization/generate.mjs; do not edit directly.\n"+adapt(p,s);
}
function outpath(p){return p.startsWith("content/")?"src/en/"+p:"src/en/"+p.slice(4);}
function metadata(en){return "// Generated from the approved translation catalog.\nexport const adminLabels="+JSON.stringify(en.entries.filter(e=>e.file==="src/worker.js").map(e=>e.translation_template_en))+";\nexport const commandDescriptions="+JSON.stringify(en.entries.filter(e=>e.file==="scripts/sync-commands.ps1").map(e=>e.translation_template_en))+";\n";}
const en=JSON.parse(readFileSync('tools/localization/registry-en.json','utf8'));
function emit(p,s){if(process.argv.includes('--check'))assert.equal(readFileSync(p,'utf8'),s,p);else{mkdirSync(dirname(p),{recursive:true});writeFileSync(p,s);}}

// Keep the approved translation catalogs immutable. Reproduce subsequent runtime changes explicitly.
const runtimeDelta=JSON.parse(readFileSync('tools/localization/runtime-delta.json','utf8'));
function applyRuntimeDelta(path,value){
  const edits=runtimeDelta.files[path];
  if(!edits)return value;
  const lines=value.split('\n');
  for(const {at,before,after} of [...edits].reverse()){
    assert.deepEqual(lines.slice(at,at+before.length),before,path+' runtime delta baseline mismatch');
    lines.splice(at,before.length,...after);
  }
  return lines.join('\n');
}
for(const p of targets)emit(outpath(p),applyRuntimeDelta(outpath(p),generate(p,execFileSync('git',['show',base+':'+p],{encoding:'utf8'}),en)));
emit('src/en/metadata.js',metadata(en));
console.log('English generated modules verified: '+(targets.length+1));
