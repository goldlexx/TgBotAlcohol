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
const registrationStage=fsm=>{
  if(fsm?.flow==='new'){
    if(['check','background'].includes(fsm.step))return 1;
    if(['zone','zoneText','zoneConfirm'].includes(fsm.step))return 2;
    if(['date','dateInput','dateTime','dateAmbiguous'].includes(fsm.step))return 3;
  }
  if(fsm?.flow==='onboard'&&['reportTime','reportTimeText'].includes(fsm.step))return 4;
  return null;
};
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
  const stage=registrationStage(state.fsm);
  if(stage&&state.fsm.token&&response.buttons?.some(row=>row.some(b=>b.callback_data?.startsWith(state.fsm.token+':')))){
    const title=lang==='en'?'Step '+stage+' of 4'+(stage===4?' (optional)':''):'Шаг '+stage+' из 4'+(stage===4?' (необязательно)':'');
    response={...response,text:title+'\n\n'+response.text};
  }
  if(response.followup)response={...response,followup:decorate(response.followup,state,env,now,state.fsm?.token)};
  return response;
}
export function localizedDialog(state,input,now,env){
  const choice=selectLanguage(state,input),lang=state.language,v=localeViews(lang),handler=lang==='en'?enDialog:ruDialog;
  const previousToken=state.fsm?.token;
  let response;
  if(state.profileInvalid)state.profile=null; // Never replace the saved raw profile in storage.
  const command=input.text?.match(/^\/(start|help|privacy|delete|morning|cancel)(?:@[A-Za-z0-9_]+)?(?:\s|$)/)?.[1];
  const route=command??input.callback?.match(/^n:(.+)$/)?.[1]??aliases.get(input.text);
  const deleting=state.fsm.step==='delete'&&state.fsm.token&&input.callback?.startsWith(state.fsm.token+':');
  const recoveryAllowed=deleting||route==='delete'||route==='cancel'||route==='privacy'||route==='help'||route==='physical'||route==='emergency'||route?.startsWith('care');
  if(state.profileInvalid&&!recoveryAllowed){
    response=v.screen(lang==='en'?'Some saved settings could not be read. Your history has not been reset. Contact the developer or use /delete to remove your data.':'Не удалось прочитать часть сохранённых настроек. История не сброшена. Обратись к разработчику или используй /delete для удаления данных.',[v.nav(lang==='en'?'My data':'Мои данные','privacy')],[v.nav(lang==='en'?'Help now':'Помощь сейчас','help')]);
  }else if(input.unsupported){
    response=state.fsm.step?v.screen(lang==='en'?'Use the buttons or enter your answer as text.':'Используй кнопки или введи ответ текстом.',[v.nav(lang==='en'?'Continue':'Продолжить','resume')]):null;
  }else if(input.text&&!route&&state.fsm.step&&Number.isSafeInteger(input.updateId)&&Number.isSafeInteger(state.fsm.stepUpdateId)&&Number.isFinite(state.fsm.stepEnteredAt)&&now>=state.fsm.stepEnteredAt&&now-state.fsm.stepEnteredAt<7*86400000&&input.updateId<=state.fsm.stepUpdateId){
    response=v.screen(lang==='en'?'That message belongs to an earlier step. Please continue the current step.':'Это сообщение относится к предыдущему шагу. Продолжи текущий ввод.',[v.nav(lang==='en'?'Continue':'Продолжить','resume')]);
  }else if(input.callback==='n:language'){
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
  if(state.fsm?.token&&state.fsm.token!==previousToken&&Number.isSafeInteger(input.updateId)&&input.updateId>=0){
    state.fsm={...state.fsm,stepUpdateId:input.updateId,stepEnteredAt:now};
    state.changed=true;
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
