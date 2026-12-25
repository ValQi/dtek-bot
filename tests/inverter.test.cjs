const {test}=require('node:test'),assert=require('node:assert/strict');
process.env.DTEK_ADDRESSES_JSON=JSON.stringify([{id:'one',label:'Example',street:'Example',house:'1',url:'https://www.dtek-kem.com.ua/ua/shutdowns'}]);
const inverter=require('../src/inverter.cjs');
const env={DEYE_APP_ID:'app',DEYE_APP_SECRET:'secret',DEYE_EMAIL:'a@example.com',DEYE_PASSWORD:'pass',INVERTER_CHAT_IDS:'10, -100'};
const device=(time,grid,extra={})=>({deviceSn:'SN',deviceState:1,collectionTime:Math.floor(time/1000),dataList:Object.entries({GridFrequency:grid?'50.01':'0',GridVoltageL1:grid?'228.4':'0',SOC:'87',TotalConsumptionPower:'2140',...extra}).map(([key,value])=>({key,value,unit:''}))});
const T=Date.parse('2026-12-25T10:00:00Z'),MIN=60000;

test('grid changes are announced once, with boiler advice, and failed deliveries are retried',async()=>{
 const state=inverter.fresh(),sent=[];let down=false;
 const send=async(text,id)=>{if(down)throw Error('x');sent.push({text,id});};
 const step=async(at,grid)=>{inverter.apply(state,{reading:inverter.parse(device(at,grid))},at);await inverter.notify(state,env,send);};
 await step(T,true);assert.deepEqual(sent.map(m=>m.id),['10','-100']);assert.match(sent[0].text,/есть сеть/);
 await step(T+MIN,true);assert.equal(sent.length,2);
 down=true;await assert.rejects(step(T+5*MIN,false));down=false;
 await step(T+6*MIN,false);assert.equal(sent.length,4);
 assert.match(sent[2].text,/нет сети/);assert.match(sent[2].text,/Выключите бойлеры/);assert.match(sent[2].text,/Батарея: 87%/);assert.match(sent[2].text,/2,1 кВт/);
 await step(T+135*MIN,true);assert.equal(sent.length,6);assert.match(sent[4].text,/примерно 2 ч 10 мин/);
});
test('battery levels are announced once per outage and only without grid',async()=>{
 const state=inverter.fresh(),sent=[],only={...env,INVERTER_CHAT_IDS:'10'};let down=false,at=T;
 const step=async(soc,grid=false)=>{at+=5*MIN;inverter.apply(state,{reading:inverter.parse(device(at,grid,{SOC:String(soc)}))},at);const n=sent.length;await inverter.notify(state,only,async t=>{if(down)throw Error('x');sent.push(t);});return sent.slice(n);};
 await step(45,true);assert.equal((await step(35,true)).length,0,'no battery alerts while grid is on');
 await step(80,true);let m=await step(80);assert.equal(m.length,1);assert.match(m[0],/нет сети/);
 assert.equal((await step(51)).length,0);
 m=await step(50);assert.equal(m.length,1);assert.match(m[0],/Батарея инвертора: 50%/);assert.match(m[0],/Без сети примерно 10 мин/);
 assert.equal((await step(49)).length,0);assert.equal((await step(52)).length,0);assert.equal((await step(50)).length,0,'no repeats when charge wobbles');
 down=true;await assert.rejects(step(39));down=false;assert.match((await step(39))[0],/39%/);
 m=await step(19);assert.equal(m.length,1,'skipped levels give one message');assert.match(m[0],/19%/);assert.match(m[0],/Отключите всё лишнее/);
 assert.match((await step(10))[0],/10%/);assert.equal((await step(5)).length,0);
 assert.match((await step(6,true))[0],/есть сеть/);
 m=await step(35);assert.equal(m.length,1);assert.match(m[0],/нет сети/);assert.equal((await step(34)).length,0,'level already shown in the outage message');
 assert.match((await step(30))[0],/30%/);
});
test('stale, offline or failed data means unknown, never an outage',async()=>{
 const state=inverter.fresh(),sent=[],send=async t=>sent.push(t),only={...env,INVERTER_CHAT_IDS:'10'};
 inverter.apply(state,{error:'Deye Cloud не отвечает.'},T);await inverter.notify(state,only,send);assert.equal(sent.length,0);
 const reading=inverter.parse(device(T,true));
 inverter.apply(state,{reading},T);await inverter.notify(state,only,send);
 inverter.apply(state,{error:'x'},T+10*MIN);assert.equal(state.status,'on');
 inverter.apply(state,{reading},T+16*MIN);await inverter.notify(state,only,send);
 assert.equal(state.status,'offline');assert.match(sent[1],/неизвестно/);assert.match(sent[1],/сеть была/);
 inverter.apply(state,{reading:inverter.parse(device(T+20*MIN,true))},T+20*MIN);await inverter.notify(state,only,send);
 assert.match(sent[2],/Связь с инвертором восстановлена/);assert.doesNotMatch(sent[2],/Сети не было/);
 inverter.apply(state,{reading:inverter.parse({...device(T+21*MIN,false),deviceState:3})},T+21*MIN);assert.equal(state.status,'offline');
});
test('phases: unused L2/L3 are ignored, a lost phase counts as no grid',()=>{
 const run=(...volts)=>{const s=inverter.fresh();volts.forEach((v,i)=>inverter.apply(s,{reading:inverter.parse(device(T+i*MIN,true,{GridVoltageL1:v[0],GridVoltageL2:v[1],GridVoltageL3:v[2]}))},T+i*MIN));return s.status;};
 assert.equal(run([230,0,0]),'on');assert.equal(run([230,231,229]),'on');assert.equal(run([230,231,229],[230,0,229]),'off');assert.equal(run([0,0,0]),'off');
 assert.equal(inverter.parse(device(T,true,{GridVoltageL1:undefined,GridVoltageL1L2:'231.4'})).voltage.L1L2,231.4);
 assert.throws(()=>inverter.parse({collectionTime:T/1000,dataList:[{key:'SOC',value:'5'}]}),/нет напряжения/);
});
test('Deye client discovers the inverter, caches the token, re-authenticates and pauses rejected logins',async()=>{
 const original=global.fetch,calls=[];let expired=false,rejectLogin=false;
 global.fetch=async(url,o)=>{
  const path=new URL(url).pathname.replace('/v1.0','');calls.push(path);const body=JSON.parse(o.body);
  if(path==='/account/token'){assert.equal(body.password,'d74ff0ee8da3b9806b18c877dbf29bbde50b5bd8e4dad7a3a725000feb82e8f1');expired=false;return Response.json(rejectLogin?{success:false,code:'1',msg:'bad password'}:{success:true,accessToken:'tok',expiresIn:'5183999'});}
  assert.equal(o.headers.Authorization,'Bearer tok');
  if(expired)return Response.json({success:false,code:'2101019',msg:'auth invalid token'});
  if(path==='/station/listWithDevice')return Response.json({success:true,stationList:[{deviceListItems:[{deviceSn:'SN',deviceType:'INVERTER'}]}]});
  assert.deepEqual(body,{deviceList:['SN']});return Response.json({success:true,deviceDataList:[device(T,true)]});
 };
 try{
  const session={};
  assert.equal((await inverter.poll(env,session,T)).soc,87);assert.deepEqual(calls.splice(0),['/account/token','/station/listWithDevice','/device/latest']);
  await inverter.poll(env,session,T+MIN);assert.deepEqual(calls.splice(0),['/device/latest']);
  expired=true;await inverter.poll(env,session,T+2*MIN);assert.deepEqual(calls.splice(0),['/device/latest','/account/token','/device/latest']);
  assert.ok(!JSON.stringify(session).includes('secret'));
  rejectLogin=true;const bad={};
  await assert.rejects(inverter.poll(env,bad,T),/отклонил вход/);await assert.rejects(inverter.poll(env,bad,T+MIN),/отклонил вход/);assert.equal(calls.splice(0).length,1);
  rejectLogin=false;await inverter.poll({...env,DEYE_EMAIL:'b@example.com'},bad,T+2*MIN);
  await assert.rejects(inverter.poll({...env,DEYE_BASE_URL:'https://evil.example/v1.0'},{},T),/DEYE_BASE_URL/);
 }finally{global.fetch=original;}
});
test('worker: cron, private access, /inverter, /stop and restart',async()=>{
 const {default:worker,BotState}=await import('../worker/index.mjs');
 const store=new Map(),sent=[],menus=[];let ready,grid=true;
 const ctx={storage:{get:async k=>structuredClone(store.get(k)),put:async(k,v)=>store.set(k,structuredClone(v)),delete:async k=>store.delete(k)},blockConcurrencyWhile:fn=>{ready=fn();}};
 const e={...env,INVERTER_CHAT_IDS:'10',BOT_USERNAME:'test_bot',TELEGRAM_BOT_TOKEN:'fake'};
 let bot=new BotState(ctx,e);await ready;e.BOT={idFromName:()=>1,get:()=>bot};
 const original=global.fetch;let offset=0;
 global.fetch=async(url,o)=>{
  const body=JSON.parse(o.body);
  if(url.includes('deyecloud'))return Response.json(url.includes('token')?{success:true,accessToken:'tok',expiresIn:5e6}:url.includes('listWithDevice')?{success:true,stationList:[{deviceListItems:[{deviceSn:'SN'}]}]}:{success:true,deviceDataList:[device(Date.now()+(offset+=1000),grid)]});
  if(url.endsWith('/sendMessage'))sent.push(body);if(url.endsWith('/setMyCommands'))menus.push(body);
  return Response.json({ok:true,result:{message_id:1}});
 };
 const tick=async()=>{const jobs=[];await worker.scheduled({cron:'* * * * *'},e,{waitUntil:p=>jobs.push(p)});await Promise.all(jobs);};
 let n=0;const say=(text,id)=>bot.fetch(new Request('https://internal/telegram',{method:'POST',body:JSON.stringify({update_id:++n,message:{chat:{id,type:'private'},from:{id},text}})}));
 try{
  await tick();assert.equal(sent.length,1);assert.equal(sent[0].chat_id,'10');
  await say('/inverter',99);assert.match(sent.at(-1).text,/ID чата: 99/);assert.doesNotMatch(sent.at(-1).text,/Батарея/);
  await say('/inverter',10);assert.match(sent.at(-1).text,/есть сеть/);assert.equal(menus.length,1);assert.deepEqual(menus[0].commands.map(c=>c.command),['start','addresses','status','stop','inverter']);
  await say('/week',10);assert.match(sent.at(-1).text,/есть сеть/,'/week is not a command');
  bot=new BotState(ctx,e);await ready;let count=sent.length;await tick();assert.equal(sent.length,count,'restart does not repeat alerts');
  grid=false;await tick();assert.equal(sent.length,count+1);assert.match(sent.at(-1).text,/Выключите бойлеры/);
  await say('/stop',10);count=sent.length;grid=true;await tick();assert.equal(sent.length,count);
  await say('/inverter',10);grid=false;await tick();assert.match(sent.at(-1).text,/Выключите бойлеры/);
  assert.equal((await worker.fetch(new Request('https://example.com/inverter',{method:'POST',body:'{}'}),e)).status,404);
 }finally{global.fetch=original;}
});
