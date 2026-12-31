// Состояние сети на инверторе Deye. Данные читаются из Deye Cloud OpenAPI, управляющие команды не отправляются.
const crypto=require('node:crypto');
const DEFAULT_URL='https://eu1-developer.deyecloud.com/v1.0';
const STALE_MS=15*60000;      // Инвертор обычно передаёт данные раз в 3–5 минут.
const LOGIN_PAUSE_MS=15*60000; // Не повторять отклонённый вход каждую минуту, чтобы не заблокировать аккаунт.
const BATTERY_LEVELS=[50,40,30,20,10]; // Пороги заряда для предупреждений, пока нет сети.
const RUNTIME_WINDOW_MS=30*60000,EFFICIENCY=0.9; // Усреднение расхода и потери инвертора.
const MIN_VOLTAGE=160,MIN_FREQUENCY=40;
const sha256=s=>crypto.createHash('sha256').update(s,'utf8').digest('hex');
const fail=(message,extra={})=>Object.assign(Error(message),{safe:true},extra);

const configured=env=>!!(env.DEYE_APP_ID&&env.DEYE_APP_SECRET&&env.DEYE_EMAIL&&env.DEYE_PASSWORD);
const chats=env=>String(env.INVERTER_CHAT_IDS||'').split(/[\s,]+/).filter(id=>/^-?\d+$/.test(id));
// Инверторы: первый задаётся секретами без номера, следующие с суффиксом _2.._5.
// Приложение Deye и список чатов по умолчанию общие, вход в аккаунт у каждого свой.
function list(env){
 const found=[{key:'inverter',number:1,env}];
 for(let n=2;n<=5;n++){
  const own=name=>env[name+'_'+n];
  if(!own('DEYE_EMAIL')&&!own('DEYE_PASSWORD'))continue;
  found.push({key:'inverter'+n,number:n,env:{
   DEYE_APP_ID:own('DEYE_APP_ID')||env.DEYE_APP_ID,DEYE_APP_SECRET:own('DEYE_APP_SECRET')||env.DEYE_APP_SECRET,
   DEYE_EMAIL:own('DEYE_EMAIL'),DEYE_PASSWORD:own('DEYE_PASSWORD'),DEYE_DEVICE_SN:own('DEYE_DEVICE_SN'),
   DEYE_BASE_URL:own('DEYE_BASE_URL')||env.DEYE_BASE_URL,INVERTER_CHAT_IDS:own('INVERTER_CHAT_IDS')||env.INVERTER_CHAT_IDS,INVERTER_NAME:own('INVERTER_NAME'),BATTERY_KWH:own('BATTERY_KWH'),BATTERY_RESERVE:own('BATTERY_RESERVE')}});
 }
 return found.map(i=>({...i,env:{...i.env,INVERTER_NAME:i.env.INVERTER_NAME||(found.length>1?'Инвертор '+i.number:'')}}));
}
const title=env=>env.INVERTER_NAME?'📍 '+env.INVERTER_NAME+'\n':'';
function baseUrl(env){
 const u=new URL(env.DEYE_BASE_URL||DEFAULT_URL);
 if(u.protocol!=='https:'||!u.hostname.endsWith('.deyecloud.com')||u.username||u.password||u.port)throw fail('Неверный DEYE_BASE_URL.');
 return u.href.replace(/\/$/,'');
}
async function post(url,body,token){
 let response,data;
 try{
  response=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:JSON.stringify(body),signal:AbortSignal.timeout(15000)});
  data=await response.json();
 }catch{if(!response||response.ok)throw fail('Deye Cloud не отвечает.');}
 if(response.ok&&data?.success)return data;
 if(response.status===429||response.status>=500)throw fail('Deye Cloud временно недоступен (HTTP '+response.status+').');
 throw fail('Deye Cloud отклонил запрос (код '+String(data?.code??response.status).replace(/[^\w-]/g,'').slice(0,20)+').',{rejected:true,auth:response.status===401||response.status===403||/token|auth/i.test(data?.msg||'')});
}

// session: {account, token, expires, sn, retryAt}. Хранится между запусками, чтобы не входить заново каждую минуту.
async function poll(env,session={},now=Date.now()){
 const base=baseUrl(env),password=sha256(env.DEYE_PASSWORD);
 const account=sha256([base,env.DEYE_APP_ID,env.DEYE_APP_SECRET,env.DEYE_EMAIL,password].join('\n')).slice(0,16);
 if(session.account!==account){for(const k of Object.keys(session))delete session[k];session.account=account;}
 const login=async()=>{
  if(session.retryAt>now)throw fail('Deye Cloud отклонил вход. Проверьте DEYE_APP_ID, DEYE_APP_SECRET, DEYE_EMAIL и DEYE_PASSWORD.');
  let r;
  try{r=await post(base+'/account/token?appId='+encodeURIComponent(env.DEYE_APP_ID),{appSecret:env.DEYE_APP_SECRET,email:env.DEYE_EMAIL,password});}
  catch(e){if(e.rejected){session.retryAt=now+LOGIN_PAUSE_MS;throw fail('Deye Cloud отклонил вход. Проверьте DEYE_APP_ID, DEYE_APP_SECRET, DEYE_EMAIL и DEYE_PASSWORD.');}throw e;}
  if(!r.accessToken)throw fail('Deye Cloud не выдал токен.');
  session.token=String(r.accessToken).replace(/^bearer\s+/i,'');delete session.retryAt;
  session.expires=now+(Number(r.expiresIn)>600?Number(r.expiresIn)-300:1500)*1000;
 };
 const call=async(path,body)=>{
  const cached=session.token&&session.expires>now;
  if(!cached)await login();
  try{return await post(base+path,body,session.token);}
  catch(e){if(!cached||!e.auth)throw e;delete session.token;await login();return post(base+path,body,session.token);}
 };
 let sn=env.DEYE_DEVICE_SN||session.sn;
 if(!sn){
  const r=await call('/station/listWithDevice',{deviceType:'INVERTER',page:1,size:10});
  const found=[...new Set((r.stationList||[]).flatMap(s=>s.deviceListItems||[]).filter(d=>d.deviceSn&&(!d.deviceType||d.deviceType==='INVERTER')).map(d=>d.deviceSn))];
  if(!found.length)throw fail('В аккаунте Deye Cloud не найден инвертор. Укажите DEYE_DEVICE_SN.');
  if(found.length>1)throw fail('В аккаунте несколько инверторов. Укажите нужный в DEYE_DEVICE_SN.');
  sn=session.sn=found[0];
 }
 const r=await call('/device/latest',{deviceList:[sn]});
 if(!r.deviceDataList?.[0])throw fail('Deye Cloud не вернул данные инвертора.');
 return parse(r.deviceDataList[0]);
}

function parse(device){
 const values={};for(const d of device.dataList||[])if(d?.key)values[d.key]=d.value;
 const number=key=>{const v=values[key];if(v===undefined||v===null||v==='')return null;const n=parseFloat(v);return Number.isFinite(n)?n:null;};
 const voltage={};for(const key of Object.keys(values))if(/^GridVoltage(L\d(L\d)?)?$/.test(key)&&number(key)!==null)voltage[key.slice(11)||'L1']=number(key);
 const t=Number(device.collectionTime);
 if(!(t>0))throw fail('Deye Cloud не указал время данных инвертора.');
 const frequency=number('GridFrequency');
 if(frequency===null&&!Object.keys(voltage).length)throw fail('В данных инвертора нет напряжения и частоты сети. Поля: '+Object.keys(values).filter(k=>/grid|freq|volt/i.test(k)).join(', ').slice(0,600));
 return {time:t<1e12?t*1000:t,online:Number(device.deviceState)!==3,voltage,frequency,soc:number('SOC'),load:number('TotalConsumptionPower')??number('UPSLoadPower'),battery:number('BatteryPower')};
}

const fresh=()=>({status:null,grid:null,since:null,phases:[],reading:null,error:null,level:null,sent:{},levels:{},muted:{},off:{},trail:[],start:null,session:{}});
// Сеть есть, когда в норме частота и напряжение на каждой фазе, которая раньше была под напряжением.
// Поэтому нули L2/L3 у однофазных моделей не мешают, а пропажа одной фазы у трёхфазных заметна.
function hasGrid(state,r){
 if(r.frequency!==null&&r.frequency<MIN_FREQUENCY)return false;
 const names=Object.keys(r.voltage);if(!names.length)return true;
 state.phases=[...new Set([...state.phases,...names.filter(k=>r.voltage[k]>=MIN_VOLTAGE)])];
 const known=state.phases.filter(k=>k in r.voltage);
 return known.length>0&&known.every(k=>r.voltage[k]>=MIN_VOLTAGE);
}
function apply(state,{reading,error},now=Date.now()){
 state.error=error||null;
 if(reading&&(!state.reading||reading.time>=state.reading.time)){
  const repeated=state.reading?.time===reading.time;state.reading=reading;
  if(reading.online&&now-reading.time<=STALE_MS){
   const grid=hasGrid(state,reading);
   if(grid!==state.grid){state.previousSince=state.grid===null?null:state.since;state.grid=grid;state.since=reading.time;}
   state.status=grid?'on':'off';
   if(grid){state.trail=[];state.start=null;}
   else if(!repeated||!state.trail.length){
    state.start??={time:reading.time,soc:reading.soc};
    state.trail=[...state.trail,{time:reading.time,use:consumption(reading)}].filter(p=>reading.time-p.time<=RUNTIME_WINDOW_MS);
   }
   // Самый низкий порог, пройденный за это отключение. Небольшой рост заряда не повторяет предупреждение.
   if(grid){state.level=null;state.levels={};}
   else if(reading.soc!==null)state.level=BATTERY_LEVELS.filter(l=>reading.soc<=l||l===state.level).at(-1)??null;
   return;
  }
 }
 // Без показаний ни разу — ещё не настроено, уведомлять не о чем.
 if(state.reading&&(!state.reading.online||now-state.reading.time>STALE_MS))state.status='offline';
}

const clock=t=>new Date(t).toLocaleString('ru-RU',{timeZone:'Europe/Kyiv',day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'});
function duration(ms){const m=Math.max(1,Math.round(ms/60000)),h=Math.floor(m/60);return ((h?h+' ч ':'')+(m%60||!h?m%60+' мин':'')).trim();}
// Расход батареи в Вт. Мощность батареи (плюс — разряд) уже включает потери инвертора; без неё берём нагрузку с запасом.
function consumption(r){
 if(r.battery>0)return Math.max(r.battery,r.load??0);
 return r.battery<0||r.load===null?null:r.load/EFFICIENCY;
}
const round=ms=>Math.max(1,Math.round(ms/3e5))*3e5; // До 5 минут: точнее оценка не бывает.
const setting=(value,min,max)=>{const n=parseFloat(String(value??'').replace(',','.'));return n>=min&&n<=max?n:null;};
// На сколько хватит батареи до резерва. С известной ёмкостью — по среднему расходу за полчаса,
// без неё — по фактической скорости разряда за это отключение.
function runtime(state,env){
 const r=state.reading,reserve=setting(env.BATTERY_RESERVE,0,90)??20,capacity=setting(env.BATTERY_KWH,0.5,500);
 if(r.soc===null)return '';
 if(state.status==='off'){
  if(r.soc<=reserve)return 'Запас: заряд уже на минимуме ('+reserve+'%), батарея может отключиться.\n';
  if(r.battery<0)return 'Запас: батарея сейчас заряжается.\n';
  const used=state.trail.map(p=>p.use).filter(u=>u!==null),average=used.reduce((a,b)=>a+b,0)/used.length;
  let ms=null;
  if(capacity&&average>=10)ms=capacity*1000*(r.soc-reserve)/100/average*36e5;
  else if(!capacity&&state.start?.soc-r.soc>=3&&r.time-state.start.time>=20*60000)ms=(r.soc-reserve)*(r.time-state.start.time)/(state.start.soc-r.soc);
  if(ms===null)return capacity?'':'Запас: посчитаю, когда батарея немного разрядится.\n';
  if(ms>48*36e5)return 'Хватит больше чем на 2 суток (останется '+reserve+'%).\n';
  ms=round(ms);return 'Хватит примерно на '+duration(ms)+', до '+clock(r.time+ms)+' (останется '+reserve+'%).\n';
 }
 if(state.status==='on'&&capacity&&r.load>=10&&r.soc>reserve){
  const ms=capacity*1000*(r.soc-reserve)/100/(r.load/EFFICIENCY)*36e5;
  return 'Если сеть пропадёт, при такой нагрузке хватит '+(ms>48*36e5?'больше чем на 2 суток':'примерно на '+duration(round(ms)))+'.\n';
 }
 return '';
}
function details(r,left=''){
 const out=[];
 if(r.soc!==null)out.push('Батарея: '+Math.round(r.soc)+'%');
 if(r.load!==null)out.push('Нагрузка: '+(r.load/1000).toFixed(1).replace('.',',')+' кВт');
 const phases=Object.entries(r.voltage).filter(([,v])=>v>0);
 if(phases.length)out.push('Напряжение сети: '+phases.map(([k,v])=>(phases.length>1?k+' ':'')+Math.round(v)+' В').join(', '));
 out.push(left+'Данные инвертора: '+clock(r.time));
 return out.join('\n');
}
// previous — последний статус, о котором этот чат уже получил сообщение.
function message(state,previous,env={}){
 const r=state.reading,left=runtime(state,env);
 if(state.status==='offline')return '⚠️ Нет свежих данных от инвертора\nЕсть ли сеть, неизвестно. Возможно, пропал интернет или недоступен Deye Cloud.\nПоследние данные: '+clock(r.time)+(state.grid===null?'':state.grid?', сеть была.':', сети не было.');
 const link=previous==='offline'?'Связь с инвертором восстановлена.\n':'';
 const changed=previous&&previous!==state.status&&state.previousSince;
 if(state.status==='off')return link+'🔴 На инверторе нет сети\nРабота от батареи. Выключите бойлеры.\n'+details(r,left);
 return link+'🟢 На инверторе есть сеть\nБойлеры можно включать.\n'+(changed&&previous==='off'?'Сети не было примерно '+duration(state.since-state.previousSince)+'.\n':'')+details(r,left);
}
function batteryMessage(state,env={}){
 const r=state.reading;
 return (r.soc<=20?'🪫':'🔋')+' Батарея инвертора: '+Math.round(r.soc)+'%\nСети нет, работа от батареи.'+(r.soc<=20?' Отключите всё лишнее.':'')+'\n'+(r.load!==null?'Нагрузка: '+(r.load/1000).toFixed(1).replace('.',',')+' кВт\n':'')+runtime(state,env)+'Без сети примерно '+duration(r.time-state.since)+'\nДанные инвертора: '+clock(r.time);
}
async function notify(state,env,send){
 if(!state.status)return;
 let failed=false;
 for(const id of chats(env)){
  if(state.muted[id]||state.off[id])continue;
  const low=state.status==='off'&&state.level!==null&&state.level<(state.levels[id]??Infinity);
  if(state.sent[id]===state.status&&!low)continue;
  try{
   // В сообщении о пропаже сети заряд уже указан, отдельное предупреждение не нужно.
   if(state.sent[id]!==state.status){await send(title(env)+message(state,state.sent[id],env),id);state.sent[id]=state.status;}
   else await send(title(env)+batteryMessage(state,env),id);
   if(low)state.levels[id]=state.level;
  }
  catch(e){if(e.blocked)state.muted[id]=true;else failed=true;}
 }
 if(failed)throw Error('Some inverter deliveries failed');
}
// Ответ на /inverter по одному инвертору. Данные дома видят только чаты из INVERTER_CHAT_IDS.
const denied=id=>'У этого чата нет доступа к данным инвертора.\nID чата: '+id+'\nВладелец бота может добавить его в INVERTER_CHAT_IDS.';
async function command(state,env,send,id){
 delete state.muted[id];
 if(!configured(env))await send(title(env)+'Инвертор ещё не подключён: в Cloudflare не заданы доступы Deye Cloud.',id);
 else if(!state.status)await send(title(env)+'Данных от инвертора пока нет.'+(state.error?'\n'+state.error:' Проверка идёт каждые несколько минут, повторите чуть позже.'),id);
 else{await send(title(env)+message(state,undefined,env)+(state.error?'\nПоследняя проверка: '+state.error:'')+'\nУведомления включены, отключить: /stop',id);state.sent[id]=state.status;if(state.status==='off'&&state.level!==null)state.levels[id]=state.level;}
}
// Меню /inverters: каждый чат сам выбирает, по каким инверторам получать сообщения. По умолчанию — по всем доступным.
// Кнопка хранит итоговое значение, а не «переключить», поэтому повторная доставка нажатия ничего не портит.
function menu(items,id,actor){
 const silent=i=>!!(i.state.off[id]||i.state.muted[id]),chosen=items.filter(i=>!silent(i)).length;
 return {text:'Выберите, по каким инверторам присылать сообщения.\nНажмите на адрес, чтобы включить или выключить его. Выбор сохраняется сразу.\n\nВыбрано: '+chosen+' из '+items.length,
  markup:{inline_keyboard:items.map(i=>[{text:(silent(i)?'⬜ ':'✅ ')+(i.env.INVERTER_NAME||'Инвертор'),callback_data:['inv',actor,i.number,silent(i)?1:0].join(':')}])}};
}
function choose(state,id,on){
 if(!on){state.off[id]=true;return;}
 if(!state.off[id]&&!state.muted[id])return;
 delete state.off[id];delete state.muted[id];delete state.sent[id];delete state.levels[id]; // Текущее состояние придёт при ближайшей проверке.
}
module.exports={list,menu,choose,denied,configured,chats,poll,parse,fresh,apply,message,notify,command};
