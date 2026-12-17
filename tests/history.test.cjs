const {test}=require('node:test'),assert=require('node:assert/strict');
process.env.DTEK_ADDRESSES_JSON=JSON.stringify([{id:'one',label:'Example <1>',street:'Example',house:'1',url:'https://www.dtek-kem.com.ua/ua/shutdowns'}]);
const history=require('../src/history.cjs');
// 17.12.2026 is Thursday. Kyiv is UTC+2 in December.
const at=(day,hour)=>new Date(Date.UTC(2026,11,day,hour-2,10));
const cells=(off=[])=>Array.from({length:24},(_,h)=>off.includes(h)?'cell-scheduled':'cell-non-scheduled');

test('last week is Monday to Sunday in Kyiv time',()=>{
 assert.deepEqual(history.lastWeek(at(17,12)),['07.12.26','08.12.26','09.12.26','10.12.26','11.12.26','12.12.26','13.12.26']);
 assert.equal(history.lastWeek(at(14,0))[0],'07.12.26','Monday just after midnight in Kyiv');
 assert.equal(history.lastWeek(at(13,23))[0],'30.11.26','Sunday still reports the week before');
});

test('past hours keep the schedule that was in force, future hours follow updates',()=>{
 const state={};
 history.record(state,{id:'one',mode:'schedule',date:'08.12.26',cells:cells([1,2])},at(8,0));
 history.record(state,{id:'one',mode:'schedule',date:'08.12.26',cells:cells([5,20])},at(8,4));
 assert.equal(state.history.one['08.12.26'].cells,'NSSNNNNNNNNNNNNNNNNNNNNN'.slice(0,4)+'NS'+'N'.repeat(14)+'S'+'NNN');
 history.record(state,{id:'one',mode:'emergency',status:'x'},at(8,10));
 assert.deepEqual(state.history.one['08.12.26'].flags,['emergency']);
 history.record(state,{id:'one',error:'x',date:'08.12.26',cells:cells([])},at(8,11));
 assert.ok(state.history.one['08.12.26'].cells.includes('S'),'errors do not overwrite history');
 history.record(state,{id:'one',mode:'schedule',date:'09.12.26',cells:cells([])},at(30,12));
 assert.equal(state.history.one['08.12.26'],undefined,'old days are pruned');
});

test('week table shows hours, ranges, missing days and escapes labels',()=>{
 const state={};
 const half=Array(24).fill('cell-non-scheduled');half[10]='cell-first-half';half[11]='cell-scheduled';
 history.record(state,{id:'one',mode:'schedule',date:'07.12.26',cells:half},at(7,0));
 history.record(state,{id:'one',mode:'schedule',date:'08.12.26',cells:cells([0,1,2,3])},at(8,0));
 const text=history.weekText(state,{id:'one',label:'Example <1>'},at(17,12));
 assert.match(text,/Example &lt;1&gt;/);
 assert.match(text,/Пн 07\.12 ··········▌█············ 1,5ч/);
 assert.match(text,/Пн 07\.12: 10:00–10:30, 11:00–12:00/);
 assert.match(text,/Вт 08\.12: 00:00–04:00/);
 assert.match(text,/Ср 09\.12 нет данных/);
 assert.match(text,/Всего без света по графику: 5,5ч \(данные за 2 из 7 дней\)/);
 assert.match(history.weekText({},{id:'one',label:'A'},at(17,12)),/Нет сохранённых данных/);
});

test('/week command and one automatic Monday summary',async()=>{
 const {Subscriptions}=require('../src/subscriptions.cjs'),format=require('../src/format.cjs');
 const messages=[],send=async(text,id,options)=>{messages.push({text,id,options});return {message_id:messages.length};};
 const bot=new Subscriptions(null,null,send,format,()=>{},'test_bot',{answer:async()=>{},edit:async()=>{}});
 bot.state.subscribers['10']={sent:{},selected:['one']};
 history.record(bot.state,{id:'one',mode:'schedule',date:'08.12.26',cells:cells([5])},at(8,0));
 await bot.update({update_id:1,message:{chat:{id:10,type:'private'},from:{id:10},text:'/week'}});
 assert.equal(messages.length,1);assert.equal(messages[0].options.parse_mode,'HTML');
 messages.length=0;
 await bot.weekly(at(14,7));assert.equal(messages.length,0,'not before 08:00 on Monday');
 history.record(bot.state,{id:'one',mode:'schedule',date:'09.12.26',cells:cells([5])},at(9,0));
 await bot.weekly(at(14,8));assert.equal(messages.length,1);assert.match(messages[0].text,/07\.12–13\.12\.26/);
 await bot.weekly(at(14,9));assert.equal(messages.length,1,'sent once per week');
 await bot.weekly(at(15,9));assert.equal(messages.length,1,'only on Monday');
});
