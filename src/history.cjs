// История графиков ДТЭК: ДТЭК показывает только текущие графики, поэтому бот
// сам запоминает, какой график действовал в каждый час, и строит недельную таблицу.
const DtekCore=require('./core.js');
const CODE={'cell-scheduled':'S','cell-non-scheduled':'N','cell-first-half':'F','cell-second-half':'L'};
const KEEP_DAYS=21,DAY=864e5;
const DAYS=['Вс','Пн','Вт','Ср','Чт','Пт','Сб'];
const parse=d=>{const m=/^(\d{2})\.(\d{2})\.(\d{2})$/.exec(d||'');return m?Date.UTC(2000+Number(m[3]),Number(m[2])-1,Number(m[1])):NaN;};
const pad=n=>String(n).padStart(2,'0');
const fmt=t=>{const d=new Date(t);return pad(d.getUTCDate())+'.'+pad(d.getUTCMonth()+1)+'.'+pad(d.getUTCFullYear()%100);};
const escape=s=>String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');

// Прошлые часы текущего дня не переписываются: в истории остаётся график,
// который ДТЭК показывал в этот час. Будущие часы берутся из свежей проверки.
function record(state,r,now=new Date()){
 if(!r||r.error||!r.id)return;
 const today=DtekCore.clock(now),days=(state.history??={})[r.id]??={};
 if(['emergency','suspended'].includes(r.mode)){
  const day=days[today.date]??={};const flags=new Set(day.flags||[]);flags.add(r.mode);day.flags=[...flags];
 }else if(Array.isArray(r.cells)&&r.cells.length===24&&r.date&&Number.isFinite(parse(r.date))){
  const fresh=r.cells.map(c=>CODE[c]||'?').join(''),day=days[r.date]??={};
  if(r.date===today.date&&day.cells)day.cells=day.cells.slice(0,today.hour)+fresh.slice(today.hour);
  else if(!day.cells||parse(r.date)>parse(today.date))day.cells=fresh;
 }
 const oldest=parse(today.date)-KEEP_DAYS*DAY;
 for(const k of Object.keys(days))if(!(parse(k)>=oldest))delete days[k];
}

// Прошлая неделя с понедельника по воскресенье по киевскому времени.
function lastWeek(now=new Date()){
 const today=parse(DtekCore.clock(now).date),monday=today-((new Date(today).getUTCDay()+6)%7+7)*DAY;
 return Array.from({length:7},(_,i)=>fmt(monday+i*DAY));
}

function halves(cells){return [...cells].flatMap(c=>c==='S'?[1,1]:c==='F'?[1,0]:c==='L'?[0,1]:c==='N'?[0,0]:[null,null]);}
function ranges(cells){
 const h=halves(cells),out=[],time=n=>pad(Math.floor(n/2))+':'+(n%2?'30':'00');let start=null;
 for(let i=0;i<=48;i++){const off=i<48&&h[i]===1;if(off&&start===null)start=i;if(!off&&start!==null){out.push(time(start)+'–'+time(i));start=null;}}
 return out;
}
const hoursOff=cells=>halves(cells).filter(x=>x===1).length/2;
const bar=cells=>[...cells].map(c=>({S:'█',F:'▌',L:'▐',N:'·'})[c]||'?').join('');
const hours=n=>(Number.isInteger(n)?String(n):n.toFixed(1).replace('.',','))+'ч';

function weekText(state,address,now=new Date()){
 const dates=lastWeek(now),days=state.history?.[address.id]||{};
 const rows=[],details=[];let total=0,known=0;
 for(const date of dates){
  const day=days[date],name=DAYS[new Date(parse(date)).getUTCDay()]+' '+date.slice(0,5);
  if(!day?.cells&&!day?.flags){rows.push(name+' '+'нет данных');continue;}
  known++;
  if(day.cells){const n=hoursOff(day.cells);total+=n;rows.push(name+' '+bar(day.cells)+' '+hours(n));const list=ranges(day.cells);details.push(name+': '+(list.length?list.join(', '):'по графику свет весь день'));}
  else rows.push(name+' '+'график не получен');
  if(day.flags?.includes('emergency'))details.push(name+': ⚠️ ДТЭК сообщал об экстренных отключениях, график мог не действовать');
  else if(day.flags?.includes('suspended'))details.push(name+': ⚠️ ДТЭК сообщал, что график не действует');
 }
 const head='<b>'+escape(address.label)+'</b>\nГрафик отключений за прошлую неделю '+dates[0].slice(0,5)+'–'+dates[6]+'\n';
 if(!known)return head+'Нет сохранённых данных за эту неделю: бот записывает графики только с момента включения истории.';
 return head+'<pre>         00    06    12    18\n'+rows.map(escape).join('\n')+'</pre>\n'+
  '█ час без света, ▌▐ полчаса, · свет по графику\n'+escape(details.join('\n'))+
  '\n\nВсего без света по графику: '+hours(total)+(known<7?' (данные за '+known+' из 7 дней)':'')+
  '\nПриблизительно: по графику ДТЭК, который действовал в каждый час. Фактическое наличие света могло отличаться.';
}
const hasWeek=(state,ids,now=new Date())=>lastWeek(now).some(d=>ids.some(id=>state.history?.[id]?.[d]));
module.exports={record,lastWeek,weekText,hasWeek,ranges,hoursOff};
