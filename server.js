const express = require('express');
const https = require('https');
const fs = require('fs');
const schedule = require('node-schedule');
const app = express();

app.use(express.json());
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin','*');
  res.header('Access-Control-Allow-Headers','Content-Type');
  res.header('Access-Control-Allow-Methods','GET,POST,OPTIONS');
  if(req.method==='OPTIONS') return res.sendStatus(200);
  next();
});

const NOTIFY_TOKEN = process.env.LINE_NOTIFY_TOKEN || '';
const BOT_TOKEN    = process.env.LINE_BOT_TOKEN    || '';
const DATA_FILE    = './data.json';

// ── persistence ──
function loadFile(){
  try{ return JSON.parse(fs.readFileSync(DATA_FILE,'utf8')); }catch{ return null; }
}
function saveFile(d){
  try{ fs.writeFileSync(DATA_FILE,JSON.stringify(d)); }catch{}
}
let sharedData = loadFile();

// ── helpers ──
function fmt(n){ return Math.round(n).toLocaleString('th-TH'); }

function httpsPost(hostname,path,headers,body){
  return new Promise((res,rej)=>{
    const buf = Buffer.from(body);
    const req = https.request({hostname,path,method:'POST',
      headers:{...headers,'Content-Length':buf.length}},
      r=>{ let d=''; r.on('data',c=>d+=c); r.on('end',()=>res(d)); });
    req.on('error',rej);
    req.write(buf);
    req.end();
  });
}

async function lineNotify(msg){
  if(!NOTIFY_TOKEN) return;
  await httpsPost('notify-api.line.me','/api/notify',
    {'Content-Type':'application/x-www-form-urlencoded','Authorization':'Bearer '+NOTIFY_TOKEN},
    'message='+encodeURIComponent(msg));
}

async function lineReply(replyToken,text){
  if(!BOT_TOKEN) return;
  const body = JSON.stringify({replyToken,messages:[{type:'text',text}]});
  await httpsPost('api.line.me','/v2/bot/message/reply',
    {'Content-Type':'application/json','Authorization':'Bearer '+BOT_TOKEN},body);
}

// ── status summary ──
function statusText(){
  if(!sharedData) return '❌ ยังไม่มีข้อมูล กรุณาเปิด Dashboard ก่อน';
  const p = sharedData.profile;
  const portVal = (sharedData.holdings||[]).reduce((s,h)=>s+h.shares*h.curPrice,0);
  const netWorth = p.savings + portVal - p.loanBal;
  const cutoff = new Date(); cutoff.setFullYear(cutoff.getFullYear()-1);
  const annDiv = (sharedData.divs||[]).filter(d=>new Date(d.date)>=cutoff).reduce((s,d)=>s+d.amount,0);
  const investable = p.income - p.loanPmt - p.insurance - p.living;
  return `💹 LifePlan สรุปการเงิน
━━━━━━━━━━━━━━━━━
💰 รายได้:  ${fmt(p.income)} บ./เดือน
💼 ลงทุนได้: ${fmt(investable)} บ./เดือน
📊 Net Worth: ${fmt(netWorth)} บ.
📈 พอร์ต:  ${fmt(portVal)} บ.
🏠 หนี้บ้าน: ${fmt(p.loanBal)} บ.
💛 ปันผล:  ${fmt(annDiv/12)} บ./เดือน
🎯 เกษียณ: อายุ ${p.retireAge} ปี (อีก ${p.retireAge-p.age} ปี)
━━━━━━━━━━━━━━━━━`;
}

function portfolioText(){
  if(!sharedData||!(sharedData.holdings||[]).length) return '📈 ยังไม่มีหุ้นในพอร์ต';
  const rows = sharedData.holdings.map(h=>{
    const val=h.shares*h.curPrice, gain=val-h.shares*h.avgCost;
    return `• ${h.ticker}: ${fmt(val)} บ. (${gain>=0?'+':''}${fmt(gain)})`;
  });
  const total = sharedData.holdings.reduce((s,h)=>s+h.shares*h.curPrice,0);
  return `📈 พอร์ตหุ้น\n━━━━━━━━━━━\n${rows.join('\n')}\n━━━━━━━━━━━\nรวม: ${fmt(total)} บ.`;
}

// ── invest plan summary for reminder ──
const PLAN = [
  {code:'BBLAM-SET50-SSF',amt:5000},{code:'KFSMART-RMF',amt:3000},
  {code:'CPNREIT',amt:7000},{code:'WHART',amt:5000},
  {code:'ADVANC',amt:8000},{code:'LH',amt:6000},{code:'KBANK',amt:5000},{code:'CASH',amt:4000}
];
function reminderText(){
  const lines = PLAN.filter(p=>p.code!=='CASH').map(p=>`• ${p.code}: ${fmt(p.amt)} บ.`).join('\n');
  return `🎯 LifePlan — วันที่ 1 ถึงแล้ว!
━━━━━━━━━━━━━━━━━
ถึงเวลาซื้อหุ้นตามแผนประจำเดือน 📅

${lines}
━━━━━━━━━━━━━━━━━
เปิด Dashboard อัพเดตพอร์ตด้วยนะ 💪`;
}

// ── API routes ──
app.post('/api/notify', async (req,res)=>{
  const {message}=req.body;
  if(!message) return res.status(400).json({error:'no message'});
  try{ await lineNotify(message); res.json({success:true}); }
  catch(e){ res.status(500).json({error:e.message}); }
});

app.post('/api/sync', (req,res)=>{
  if(req.body&&req.body.profile){
    sharedData=req.body;
    saveFile(sharedData);
  }
  res.json({success:true});
});

app.get('/api/data', (req,res)=> res.json(sharedData||{}));

app.get('/api/status', (req,res)=> res.json({ok:true,hasData:!!sharedData,
  ts:sharedData?new Date().toISOString():null}));

// ── LINE Bot Webhook ──
app.post('/webhook', async (req,res)=>{
  res.sendStatus(200);
  for(const event of req.body.events||[]){
    if(event.type!=='message'||event.message.type!=='text') continue;
    const text = event.message.text.trim();
    const tl = text.toLowerCase();
    const rt = event.replyToken;
    const parts = text.split(/\s+/);
    let reply = '';

    if(['สถานะ','status','summary','สรุป'].includes(tl)){
      reply = statusText();
    } else if(['หุ้น','พอร์ต','port','portfolio'].includes(tl)){
      reply = portfolioText();
    } else if(tl.startsWith('หนี้')){
      const amt = parseFloat(parts[1]?.replace(/,/g,''));
      if(!isNaN(amt)&&amt>0&&sharedData){
        sharedData.profile.loanBal=amt; saveFile(sharedData);
        reply=`✅ อัพเดตยอดหนี้แล้ว\n🏠 หนี้บ้านใหม่: ${fmt(amt)} บาท`;
      } else reply='พิมพ์: หนี้ [จำนวน]\nเช่น: หนี้ 3900000';
    } else if(tl.startsWith('เงินเก็บ')||tl.startsWith('savings')){
      const amt = parseFloat(parts[1]?.replace(/,/g,''));
      if(!isNaN(amt)&&amt>0&&sharedData){
        sharedData.profile.savings=amt; saveFile(sharedData);
        reply=`✅ อัพเดตเงินเก็บแล้ว\n💰 เงินเก็บใหม่: ${fmt(amt)} บาท`;
      } else reply='พิมพ์: เงินเก็บ [จำนวน]\nเช่น: เงินเก็บ 350000';
    } else if(tl.startsWith('รายได้')||tl.startsWith('income')){
      const amt = parseFloat(parts[1]?.replace(/,/g,''));
      if(!isNaN(amt)&&amt>0&&sharedData){
        sharedData.profile.income=amt; saveFile(sharedData);
        reply=`✅ อัพเดตรายได้แล้ว\n💰 รายได้ใหม่: ${fmt(amt)} บ./เดือน`;
      } else reply='พิมพ์: รายได้ [จำนวน]\nเช่น: รายได้ 95000';
    } else if(tl.startsWith('ปันผล')||tl.startsWith('div')){
      // ปันผล ADVANC 5000
      if(parts.length>=3&&sharedData){
        const ticker=parts[1].toUpperCase();
        const amt=parseFloat(parts[2]?.replace(/,/g,''));
        if(!isNaN(amt)&&amt>0){
          const today=new Date().toISOString().slice(0,10);
          sharedData.divs=sharedData.divs||[];
          sharedData.divs.push({id:Date.now().toString(36),ticker,date:today,amount:amt,note:'via LINE'});
          saveFile(sharedData);
          reply=`✅ บันทึกปันผลแล้ว\n📊 ${ticker}: +${fmt(amt)} บาท\n📅 วันที่ ${today}`;
        }
      } else reply='พิมพ์: ปันผล [TICKER] [จำนวน]\nเช่น: ปันผล ADVANC 5500';
    } else if(['help','ช่วย','คำสั่ง','menu'].includes(tl)){
      reply=`💹 LifePlan Bot คำสั่ง
━━━━━━━━━━━━━━━━━
📊 ดูข้อมูล:
• สถานะ  — สรุปการเงิน
• หุ้น    — สรุปพอร์ต
━━━━━━━━━━━━━━━━━
✏️ อัพเดตข้อมูล:
• หนี้ [จำนวน]
• เงินเก็บ [จำนวน]
• รายได้ [จำนวน]
• ปันผล [TICKER] [จำนวน]
━━━━━━━━━━━━━━━━━
ตัวอย่าง: ปันผล CPNREIT 3200`;
    } else {
      reply='💹 LifePlan Bot\nพิมพ์ "คำสั่ง" เพื่อดูเมนู';
    }
    if(reply) await lineReply(rt,reply).catch(console.error);
  }
});

// ── Monthly reminder: 1st of month 8:00 AM ──
schedule.scheduleJob('0 8 1 * *', async ()=>{
  console.log('[Scheduler] Monthly reminder triggered');
  await lineNotify(reminderText()).catch(console.error);
});

// Weekly net worth update: every Sunday 9:00 AM
schedule.scheduleJob('0 9 * * 0', async ()=>{
  if(!sharedData) return;
  console.log('[Scheduler] Weekly summary triggered');
  await lineNotify('📊 Weekly Update\n'+statusText()).catch(console.error);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, ()=> console.log('LifePlan Server on port '+PORT));
