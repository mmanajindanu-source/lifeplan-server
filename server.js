const express=require('express');
const https=require('https');
const fs=require('fs');
const schedule=require('node-schedule');
const app=express();
app.use(express.json());
app.use((req,res,next)=>{
  res.header('Access-Control-Allow-Origin','*');
  res.header('Access-Control-Allow-Headers','Content-Type');
  res.header('Access-Control-Allow-Methods','GET,POST,OPTIONS');
  if(req.method==='OPTIONS')return res.sendStatus(200);
  next();
});

const BOT_TOKEN=process.env.LINE_BOT_TOKEN||'';
const AI_KEY=process.env.ANTHROPIC_API_KEY||'';
const DATA_FILE='./data.json';
function loadFile(){try{return JSON.parse(fs.readFileSync(DATA_FILE,'utf8'));}catch{return null;}}
function saveFile(d){try{fs.writeFileSync(DATA_FILE,JSON.stringify(d));}catch{}}
let DB=loadFile();
let userLineId=null;
function fmt(n){return Math.round(n).toLocaleString('th-TH');}

// ── HTTPS helper ──
function httpsReq(opts,body){
  return new Promise((res,rej)=>{
    const buf=body?Buffer.from(body):null;
    if(buf)opts.headers['Content-Length']=buf.length;
    const req=https.request(opts,r=>{let d='';r.on('data',c=>d+=c);r.on('end',()=>res(d));});
    req.on('error',rej);
    if(buf)req.write(buf);
    req.end();
  });
}

// ── Yahoo Finance ──
async function fetchPrice(ticker){
  const t=ticker.includes('.')?ticker:ticker+'.BK';
  try{
    const raw=await httpsReq({
      hostname:'query1.finance.yahoo.com',
      path:`/v8/finance/chart/${encodeURIComponent(t)}?interval=1d&range=1d`,
      headers:{'User-Agent':'Mozilla/5.0','Accept':'application/json'}
    });
    const j=JSON.parse(raw);
    const m=j.chart?.result?.[0]?.meta;
    if(!m)return{ticker,price:null};
    const chg=m.regularMarketPrice&&m.chartPreviousClose?
      ((m.regularMarketPrice-m.chartPreviousClose)/m.chartPreviousClose*100).toFixed(2):null;
    return{ticker,price:m.regularMarketPrice,prev:m.chartPreviousClose,
      change:chg,high:m.regularMarketDayHigh,low:m.regularMarketDayLow,
      updated:new Date().toISOString()};
  }catch(e){return{ticker,price:null,error:e.message};}
}

async function fetchPrices(tickers){
  const results={};
  await Promise.all(tickers.map(async t=>{results[t]=await fetchPrice(t);}));
  return results;
}

const WATCH_TICKERS=['ADVANC','KBANK','LH','HMPRO','INTUCH','CPALL','PTT','CPNREIT','WHART','FTREIT','KFSMART'];

// ── Claude AI ──
async function callClaude(prompt){
  if(!AI_KEY)return'❌ ยังไม่ได้ตั้ง ANTHROPIC_API_KEY ใน Railway Variables';
  const body=JSON.stringify({model:'claude-sonnet-4-20250514',max_tokens:1500,
    messages:[{role:'user',content:prompt}]});
  try{
    const raw=await httpsReq({hostname:'api.anthropic.com',path:'/v1/messages',method:'POST',
      headers:{'Content-Type':'application/json','x-api-key':AI_KEY,'anthropic-version':'2023-06-01'}},body);
    return JSON.parse(raw).content?.[0]?.text||'❌ ไม่ได้รับคำตอบ';
  }catch(e){return'❌ AI Error: '+e.message;}
}

async function aiAnalysis(){
  const p=DB?.profile;
  const holdings=DB?.holdings||[];
  const portVal=holdings.reduce((s,h)=>s+h.shares*h.curPrice,0);
  const investable=p?(p.income-p.loanPmt-p.living-p.insurance):43000;
  const existing=holdings.length?holdings.map(h=>h.ticker).join(', '):'ยังไม่มี';
  const prices=await fetchPrices(WATCH_TICKERS);
  const priceStr=Object.entries(prices).map(([t,v])=>
    v.price?`${t}: ฿${v.price} (${v.change>=0?'+':''}${v.change}%)`:t+': N/A').join(', ');
  const m=new Date().toLocaleDateString('th-TH',{month:'long',year:'numeric'});
  const prompt=`คุณเป็นผู้เชี่ยวชาญการลงทุนหุ้นไทย เน้น Dividend Investing ระยะยาว

ข้อมูลนักลงทุน (${m}):
- อายุ ${p?.age||33} ปี | เกษียณ ${p?.retireAge||47} ปี (อีก ${(p?.retireAge||47)-(p?.age||33)} ปี)
- รายได้ ${fmt(p?.income||90000)} บ./เดือน | ลงทุนได้ ${fmt(investable)} บ./เดือน
- พอร์ตปัจจุบัน ${fmt(portVal)} บาท | เป้า Passive ${fmt(p?.targetPassive||30000)} บ./เดือน
- หุ้นที่มี: ${existing}

ราคาหุ้นวันนี้: ${priceStr}

วิเคราะห์และแนะนำแผนซื้อหุ้นปันผลเดือนนี้ (งบ ~43,000 บาท):
1. แนะนำ 5-7 รายการ พร้อมจำนวนเงิน
2. ระบุ Dividend Yield คาดหวัง
3. เหตุผลสั้นๆ + ความเสี่ยง
4. สรุปปันผลรายปีที่คาดได้

ตอบภาษาไทย กระชับ ส่งผ่าน LINE ได้ เริ่มด้วย "💹 แผนลงทุน ${m}"`;
  return await callClaude(prompt);
}

// ── LINE ──
async function lineReply(rt,text){
  if(!BOT_TOKEN)return;
  const b=JSON.stringify({replyToken:rt,messages:[{type:'text',text}]});
  await httpsReq({hostname:'api.line.me',path:'/v2/bot/message/reply',method:'POST',
    headers:{'Content-Type':'application/json','Authorization':'Bearer '+BOT_TOKEN}},b);
}
async function linePush(uid,text){
  if(!BOT_TOKEN||!uid)return;
  const b=JSON.stringify({to:uid,messages:[{type:'text',text}]});
  await httpsReq({hostname:'api.line.me',path:'/v2/bot/message/push',method:'POST',
    headers:{'Content-Type':'application/json','Authorization':'Bearer '+BOT_TOKEN}},b);
}

function statusText(){
  if(!DB)return'❌ ยังไม่มีข้อมูล\nเปิด Dashboard ก่อนครับ:\nhttps://lifeplan-server-production.up.railway.app';
  const p=DB.profile,portVal=(DB.holdings||[]).reduce((s,h)=>s+h.shares*h.curPrice,0);
  const nw=p.savings+portVal-p.loanBal;
  const cutoff=new Date();cutoff.setFullYear(cutoff.getFullYear()-1);
  const annDiv=(DB.divs||[]).filter(d=>new Date(d.date)>=cutoff).reduce((s,d)=>s+d.amount,0);
  return`💹 LifePlan สรุปการเงิน\n━━━━━━━━━━━━━━━\n💰 รายได้: ${fmt(p.income)} บ./เดือน\n💼 ลงทุนได้: ${fmt(p.income-p.loanPmt-p.living-p.insurance)} บ./เดือน\n📊 Net Worth: ${fmt(nw)} บ.\n📈 พอร์ต: ${fmt(portVal)} บ.\n🏠 หนี้บ้าน: ${fmt(p.loanBal)} บ.\n💛 ปันผล: ${fmt(annDiv/12)} บ./เดือน\n🎯 เกษียณ: อายุ ${p.retireAge} ปี (อีก ${p.retireAge-p.age} ปี)\n━━━━━━━━━━━━━━━`;
}

// ── API Routes ──
app.get('/',(req,res)=>{
  if(fs.existsSync('./dashboard.html'))return res.sendFile(__dirname+'/dashboard.html');
  res.json({status:'LifePlan API Online',dashboard:'Upload dashboard.html to repo'});
});
app.post('/api/sync',(req,res)=>{if(req.body?.profile){DB=req.body;saveFile(DB);}res.json({ok:true});});
app.get('/api/data',(req,res)=>res.json(DB||{}));
app.get('/api/status',(req,res)=>res.json({ok:true,hasData:!!DB,ts:new Date().toISOString()}));
app.get('/api/stocks',async(req,res)=>{
  const tickers=(req.query.tickers||WATCH_TICKERS.join(',')).split(',');
  const prices=await fetchPrices(tickers);
  res.json({prices,updated:new Date().toISOString()});
});
app.get('/api/analyze',async(req,res)=>{
  const analysis=await aiAnalysis();
  res.json({analysis,updated:new Date().toISOString()});
});
app.post('/api/update',(req,res)=>{
  if(!DB)return res.json({ok:false,error:'No data'});
  const{field,value}=req.body;
  if(field&&value!==undefined){
    if(DB.profile[field]!==undefined)DB.profile[field]=value;
    saveFile(DB);
  }
  res.json({ok:true});
});

// ── LINE Webhook ──
app.post('/webhook',async(req,res)=>{
  res.sendStatus(200);
  for(const ev of req.body.events||[]){
    if(ev.type!=='message'||ev.message.type!=='text')continue;
    const txt=ev.message.text.trim(),tl=txt.toLowerCase(),pts=txt.split(/\s+/),rt=ev.replyToken;
    if(ev.source?.userId)userLineId=ev.source.userId;
    let reply='';
    if(['สถานะ','status','สรุป'].includes(tl)){reply=statusText();}
    else if(['หุ้น','พอร์ต','port'].includes(tl)){
      const rows=(DB?.holdings||[]).map(h=>{const v=h.shares*h.curPrice,g=v-h.shares*h.avgCost;return`• ${h.ticker}: ${fmt(v)} (${g>=0?'+':''}${fmt(g)})`;});
      reply=rows.length?`📈 พอร์ตหุ้น\n━━━━━━━\n${rows.join('\n')}\n━━━━━━━\nรวม: ${fmt((DB.holdings||[]).reduce((s,h)=>s+h.shares*h.curPrice,0))} บ.`:'📈 ยังไม่มีหุ้น';
    }
    else if(['แนะนำ','ซื้ออะไร','ลงทุน','วิเคราะห์'].includes(tl)){
      await lineReply(rt,'🤖 AI กำลังวิเคราะห์หุ้น + ราคาล่าสุด รอ 10 วินาที...');
      const rec=await aiAnalysis();
      await linePush(userLineId,rec).catch(()=>{});
      continue;
    }
    else if(['ราคา','price','หุ้นวันนี้'].includes(tl)){
      const p=await fetchPrices(WATCH_TICKERS);
      const rows=Object.entries(p).filter(([,v])=>v.price).map(([t,v])=>`${t}: ฿${v.price} (${v.change>=0?'▲':'▼'}${Math.abs(v.change)}%)`);
      reply=`📊 ราคาหุ้นวันนี้\n━━━━━━━\n${rows.join('\n')}`;
    }
    else if(tl.startsWith('หนี้')){const a=parseFloat(pts[1]?.replace(/,/g,''));if(a>0&&DB){DB.profile.loanBal=a;saveFile(DB);reply=`✅ หนี้บ้านใหม่: ${fmt(a)} บ.`;}else reply='พิมพ์: หนี้ [จำนวน]';}
    else if(tl.startsWith('เงินเก็บ')){const a=parseFloat(pts[1]?.replace(/,/g,''));if(a>0&&DB){DB.profile.savings=a;saveFile(DB);reply=`✅ เงินเก็บใหม่: ${fmt(a)} บ.`;}else reply='พิมพ์: เงินเก็บ [จำนวน]';}
    else if(tl.startsWith('รายได้')){const a=parseFloat(pts[1]?.replace(/,/g,''));if(a>0&&DB){DB.profile.income=a;saveFile(DB);reply=`✅ รายได้ใหม่: ${fmt(a)} บ./เดือน`;}else reply='พิมพ์: รายได้ [จำนวน]';}
    else if(tl.startsWith('ปันผล')&&pts.length>=3){
      const ticker=pts[1].toUpperCase(),amt=parseFloat(pts[2]?.replace(/,/g,''));
      if(amt>0&&DB){DB.divs=DB.divs||[];DB.divs.push({id:Date.now().toString(36),ticker,date:new Date().toISOString().slice(0,10),amount:amt,note:'via LINE'});saveFile(DB);reply=`✅ บันทึกปันผล ${ticker}: +${fmt(amt)} บ.`;}
      else reply='พิมพ์: ปันผล [TICKER] [จำนวน]';
    }
    else if(['help','ช่วย','คำสั่ง','menu'].includes(tl)){
      reply=`💹 LifePlan Bot คำสั่ง\n━━━━━━━━━━━━━━━\n📊 สถานะ\n📈 หุ้น | ราคา\n🤖 แนะนำ (AI วิเคราะห์)\n✏️ หนี้ / เงินเก็บ / รายได้\n💰 ปันผล [TICKER] [จำนวน]\n━━━━━━━━━━━━━━━\n🌐 Dashboard:\nhttps://lifeplan-server-production.up.railway.app`;
    }
    else reply='💹 พิมพ์ "คำสั่ง" เพื่อดูเมนู\nหรือ "แนะนำ" ให้ AI วิเคราะห์หุ้น 🤖';
    if(reply)await lineReply(rt,reply).catch(console.error);
  }
});

// ── Scheduler ──
schedule.scheduleJob('0 8 1 * *',async()=>{
  if(!userLineId)return;
  await linePush(userLineId,'🎯 วันที่ 1 ถึงแล้ว!\nAI กำลังวิเคราะห์หุ้นปันผล + ราคาล่าสุด...');
  const rec=await aiAnalysis();
  await linePush(userLineId,rec).catch(console.error);
  await linePush(userLineId,statusText()).catch(console.error);
});
schedule.scheduleJob('0 9 * * 0',async()=>{
