import { dialog as ruDialog, chooseZone as ruZone } from './dialogs.js';
import { dialog as enDialog, chooseZone as enZone } from './en/dialogs.js';
import * as ru from './views.js';
import * as en from './en/views.js';
import { withSupport } from './features/support.js';
import { appOrigin, timezoneForm, timezoneState, timezoneButton, sameTimezone, canonicalTimezone } from './features/timezone.js';

const SUPPORT_URL='https://yoomoney.ru/fundraise/1M015GU75OA.261205';
const aliases=new Map([...ru.sections.flat(),...en.sections.flat()]);
const preferred=(code,saved,manual)=>manual?(saved==='en'?'en':'ru'):typeof code==='string'&&code.trim()?(/^en(?:-[a-z0-9]+)*$/i.test(code.trim())?'en':'ru'):(saved==='en'?'en':'ru');
export const resolveLanguage=preferred;
export const localeViews=lang=>lang==='en'?en:ru;
export function selectLanguage(state,input){
  const old=state.user?.language??'ru',manual=state.user?.language_manual===1;
  const choice=/^n:language\.(ru|en)$/.exec(input.callback??'')?.[1];
  state.language=choice??preferred(input.languageCode,old,manual);
  state.languageManual=Boolean(choice||manual);
  state.languageChanged=old!==state.language||manual!==state.languageManual;
  return choice;
}
const isSettings=response=>response?.buttons?.some(row=>row.some(b=>b.callback_data==='n:aboutSettings'))&&response.buttons.some(row=>row.some(b=>b.callback_data==='n:edit.zone'));
function decorate(response,state,env,now,previousToken){
  if(!response)return response;
  const lang=state.language;
  if(timezoneForm(state.fsm)&&appOrigin(env)){
    const formVisible=response.buttons?.some(row=>row.some(b=>b.callback_data?.startsWith(state.fsm.token+':')));
    if(formVisible&&(state.fsm.token!==previousToken||!state.fsm.nonce||state.fsm.timezone_expires<=now)){
      state.fsm=timezoneState(state.fsm,env,now);
      state.changed=true;
    }
    const button=timezoneButton(env,state.fsm,now,lang);
    if(button&&formVisible){
      response={...response,buttons:[[button],...response.buttons]};
    }
  }else if(state.fsm?.nonce||state.fsm?.timezone_expires){
    const {nonce,timezone_expires,...rest}=state.fsm;
    state.fsm=rest;state.changed=true;
  }
  if(isSettings(response)){
    const buttons=response.buttons.map(row=>[...row]);
    buttons.splice(buttons.length-1,0,[{text:lang==='en'?'🌐 Language':'🌐 Язык',callback_data:'n:language'}]);
    const markup=withSupport({SUPPORT_URL},lang,{inline_keyboard:buttons});
    response={...response,buttons:markup.inline_keyboard};
  }
  if(response.followup)response={...response,followup:decorate(response.followup,state,env,now,state.fsm?.token)};
  return response;
}
export function localizedDialog(state,input,now,env){
  const choice=selectLanguage(state,input),lang=state.language,v=localeViews(lang),handler=lang==='en'?enDialog:ruDialog;
  const previousToken=state.fsm?.token;
  let response;
  if(input.callback==='n:language'){
    response=v.screen(lang==='en'?'🌐 Language':'🌐 Язык',[
      {text:(lang==='ru'?'✓ ':'')+'Русский',callback_data:'n:language.ru'},
      {text:(lang==='en'?'✓ ':'')+'English',callback_data:'n:language.en'}],
      [v.nav(lang==='en'?'Back':'Назад',state.fsm?.step?'resume':'settings')]);
  }else if(choice){
    // Keep an unfinished form intact. Restore reply keyboard only for registered profiles.
    const followup=state.fsm?.step?handler(state,{...input,callback:'n:resume',text:undefined},now):v.view(state.profile?'settings':'menu',state,now,input.id);
    response={...v.screen(lang==='en'?'Language changed.':'Язык изменён.'),keyboard:Boolean(state.profile),followup};
  }else{
    const route=aliases.get(input.text);
    response=handler(state,route?{...input,text:undefined,callback:'n:'+route}:input,now);
  }
  return decorate(response,state,env,now,previousToken);
}
export function localizedTimezone(state,mini,id,now,env){
  state.language=state.user?.language==='en'?'en':'ru';
  const lang=state.language,v=localeViews(lang);
  const zone=canonicalTimezone(mini.zone);
  const previousToken=state.fsm.token;
  let response;
  if(state.profile&&state.fsm.flow==='edit'&&sameTimezone(state.profile.zone,zone)){
    state.fsm={};state.changed=true;
    response=v.view('settings',state,now,id);
  }else response=(lang==='en'?enZone:ruZone)(state,id,now,zone);
  return decorate(response,state,env,now,previousToken);
}
