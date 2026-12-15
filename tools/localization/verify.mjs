// Adapted from TgBotSmoke tools/ru-baseline/verify-registry.mjs and
// tools/en-localization/generate.mjs: verify source blobs and exact literal locations,
// generate an isolated syntax-checked English preview without editing original code.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const base='a39dde27a59514bb1604a8b726fc6afb7bedd2c1';
const read=p=>JSON.parse(readFileSync(p,'utf8'));
const ru=read('tools/localization/registry-ru.json'),en=read('tools/localization/registry-en.json');
assert.equal(ru.control,base);
assert.equal(en.control,base);
assert.equal(ru.record_count,1048);
assert.equal(en.entries.length,ru.entries.length);
assert.equal(ru.entries.length,ru.record_count);
assert.equal(new Set(ru.entries.map(e=>e.id)).size,ru.entries.length);
const {entries:ruEntries,...ruMeta}=ru;
const {entries:enEntries,status,...enMeta}=en;
assert.deepEqual(enMeta,ruMeta);
execFileSync('git',['merge-base','--is-ancestor',base,'HEAD']);
const blob=b=>createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex');
const cyr=/[А-Яа-яЁё]/;
const num=s=>[...s.matchAll(/\d+(?:[,.]\d+)?/g)].map(x=>x[0].replace(',','.'));
const marks=s=>[...s.matchAll(/\*\*|`/g)].map(x=>x[0]);
const emojis=s=>[...s.matchAll(/\p{Extended_Pictographic}/gu)].map(x=>x[0]);
const whitespace=s=>[s.match(/^\s*/)[0],s.match(/\s*$/)[0]];
const urls=s=>[...s.matchAll(/https?:\/\/[^\s'"]+/g)].map(x=>x[0]);
const occurrences=new Map();
for(const [i,entry] of ruEntries.entries()){
  const {translation_template_en:translated,...original}=enEntries[i];
  assert.deepEqual(original,entry,entry.id);
  assert.equal(typeof translated,'string',entry.id);
  assert.ok(translated.trim()&&!cyr.test(translated),entry.id+' empty or Cyrillic');
  assert.equal(entry.original_ru,entry.source_literal.slice(1,-1).replaceAll('\\n','\n'),entry.id);
  assert.deepEqual(whitespace(translated),whitespace(entry.original_ru),entry.id+' boundary spaces');
  assert.deepEqual(marks(translated),marks(entry.original_ru),entry.id+' formatting');
  assert.deepEqual(emojis(translated),emojis(entry.original_ru),entry.id+' emojis');
  assert.deepEqual(urls(translated),urls(entry.original_ru),entry.id+' URLs');
  assert.equal((translated.match(/\n/g)||[]).length,(entry.original_ru.match(/\n/g)||[]).length,entry.id+' line breaks');
  if(entry.id==='views-262')assert.deepEqual(num(translated),['1','30','1','365']);
  else if(entry.id==='achievements-2')assert.deepEqual(num(translated),['24']);
  else assert.deepEqual(num(translated),num(entry.original_ru),entry.id+' numbers');
  for(const loc of entry.locations){
    const key=entry.file+':'+loc.line;
    if(!occurrences.has(key))occurrences.set(key,[]);
    occurrences.get(key).push({column:loc.column,raw:entry.source_literal,translated,id:entry.id});
  }
}
const files=execFileSync('git',['ls-tree','-r','--name-only',base],{encoding:'utf8'}).trim().split('\n').filter(p=>/^(src|content)\/.*\.js$/.test(p)||p==='scripts/sync-commands.ps1');
assert.deepEqual(Object.keys(ru.source_blobs).sort(),files.sort());
const tmp=mkdtempSync(join(tmpdir(),'alcohol-localization-'));
let locations=0,exceptions=0;
try{
  for(const file of files){
    // Verify the immutable catalog against its own source commit, not the evolving runtime.
    const bytes=execFileSync('git',['show',base+':'+file]);
    assert.equal(blob(bytes),ru.source_blobs[file],file+' baseline blob');
    const lines=bytes.toString('utf8').split('\n');
    const preview=lines.map((line,i)=>{
      const key=file+':'+(i+1);
      const edits=(occurrences.get(key)||[]).sort((a,b)=>b.column-a.column);
      let result=line,last=line.length;
      for(const edit of edits){
        const at=edit.column-1,end=at+edit.raw.length;
        assert.ok(end<=last,key+' overlapping edits');
        assert.equal(line.slice(at,end),edit.raw,key+' exact literal '+edit.id);
        result=result.slice(0,at)+JSON.stringify(edit.translated)+result.slice(end);
        last=at;locations++;
      }
      if(!/^\s*\/\//.test(result)&&cyr.test(result)){
        assert.ok(ru.input_rules.some(r=>r.file===file&&r.line===i+1),key+' unclassified Cyrillic: '+result);
        exceptions++;
      }
      return result;
    }).join('\n');
    if(file.endsWith('.js')){
      const out=join(tmp,file.replaceAll('/','_')+'.mjs');
      writeFileSync(out,preview);
      execFileSync(process.execPath,['--check',out],{stdio:'inherit'});
    }
  }
  assert.equal(locations,ruEntries.reduce((n,e)=>n+e.locations.length,0),'Every source location verified');
  assert.equal(exceptions,ru.input_rules.length,'All remaining Cyrillic input regexes documented');
  console.log('Verified '+ruEntries.length+' translated candidates, '+locations+' exact literal occurrences, '+files.length+' baseline source blobs, '+exceptions+' preserved input regex lines; English JS preview syntax valid.');
  console.log('This is a static catalog/preview check, not an integrated English runtime or clinical equivalence test.');
}finally{rmSync(tmp,{recursive:true,force:true});}
