const express = require("express");
const helmet = require("helmet");
const cors = require("cors");
const fs = require("node:fs/promises");
const fsSync = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const https = require("node:https");
const nodemailer = require("nodemailer");
const Database = require("better-sqlite3");

const app = express();

const PORT = Number(process.env.PORT || 4174);
const BASE_DIR = __dirname;
const IS_PRODUCTION = process.env.NODE_ENV === "production";
const DEMO_MODE = process.env.DEMO_MODE === "true" || !IS_PRODUCTION;
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(BASE_DIR, "data");
const STORE_FILE = path.join(DATA_DIR, "store.json");
const REQUEST_BODY_LIMIT = Number(process.env.REQUEST_BODY_LIMIT_BYTES || 1024 * 1024);
const EXPORT_TOKEN = process.env.EXPORT_TOKEN || "";
const SYNC_TOKEN = process.env.SYNC_TOKEN || "";
const PAYSTACK_SECRET = process.env.PAYSTACK_SECRET_KEY || "";
// Recovery safety defaults: commissioner must explicitly re-enable these features.
const PREDICTIONS_DISABLED = process.env.DLEAGUE_PREDICTIONS_ENABLED !== "true";
const NEW_REGISTRATIONS_PAUSED = process.env.DLEAGUE_NEW_REGISTRATIONS_ENABLED !== "true";
const MANUAL_CREDITS_PAUSED = process.env.DLEAGUE_MANUAL_CREDITS_ENABLED !== "true";
const OUTGOING_TRANSFERS_PAUSED = process.env.DLEAGUE_OUTGOING_TRANSFERS_ENABLED !== "true";
const PAYSTACK_PUBLIC = process.env.PAYSTACK_PUBLIC_KEY || "";
const PAYSTACK_CALLBACK = process.env.PAYSTACK_CALLBACK_URL || "";
const LIVE_FPL_TEMPLATE = process.env.LIVE_FPL_API_TEMPLATE || "";
const UCL_TEMPLATE = process.env.UCL_FANTASY_API_TEMPLATE || "";

// Live admin (only this email can see backend admin view + trigger protected actions)
const ADMIN_EMAIL = "bolade.oladejo@gmail.com";
// Render should provide a rotated private admin code; fallback preserves legacy login until migrated.
const ADMIN_ACCESS_CODE = process.env.ADMIN_ACCESS_CODE || ""; // No public or hardcoded commissioner credential

// No protected auto-restored managers in production. All managers come from real registration + payment.

const FPL_BASE = "https://fantasy.premierleague.com/api";
const { fetchH2HFixtures } = require("./h2h-fixtures");
const { snapshotCounts, validateSnapshot } = require("./backup-validation");
const {decodeBase32,equalText,matchingStep,commissionerSessionKey}=require("./commissioner-auth");
const ADMIN_TOTP_KEY=decodeBase32(process.env.ADMIN_TOTP_SECRET);
const ADMIN_SESSION_KEY=commissionerSessionKey(ADMIN_TOTP_KEY,ADMIN_ACCESS_CODE);
let lastCommissionerTotpStep=-1;
function commissionerAudit(req,event,extra={}) {
  const isIP=require("node:net").isIP;
  const forwarded=String(req.headers["x-forwarded-for"]||"").split(",").map(x=>x.trim()).filter(x=>isIP(x)).slice(0,8);
  const remote=String(req.socket?.remoteAddress||"");
  console.info("[SECURITY_AUDIT] "+JSON.stringify({event,at:new Date().toISOString(),
    peerIp:isIP(remote)?remote:null,forwardedFor:forwarded,...extra}));
}

// Prefer HTTPS email delivery when explicitly configured; retain legacy SMTP otherwise.
let mailer = null;
if (process.env.RESEND_API_KEY && process.env.RESEND_FROM_EMAIL) {
  const resendFrom = process.env.RESEND_FROM_EMAIL;
  mailer = {
    async sendMail({ to, bcc, subject, text, html, notificationKey, attachments }) {
      const recipients = Array.isArray(to) ? to : [to];
      const payload = { from: resendFrom, to: recipients, subject, text };
      if (html) payload.html = html;
      if(attachments?.length)payload.attachments=attachments.map(a=>({filename:a.filename,content:Buffer.isBuffer(a.content)?a.content.toString("base64"):a.content}));
      if (process.env.RESEND_REPLY_TO) payload.reply_to = process.env.RESEND_REPLY_TO;
      if (!payload.html && process.env.DLEAGUE_BRANDED_EMAIL === "true") {
        try { payload.html = notificationHtml({ title: subject, lines: String(text || "").split("\n") }); } catch(e) { /* Existing plain-text delivery remains available. */ }
      }
      if (bcc) {
        // Avoid duplicate delivery when the commissioner is also the recipient.
        const hidden = (Array.isArray(bcc) ? bcc : [bcc]).filter(
          address => !recipients.some(recipient => String(recipient).toLowerCase() === String(address).toLowerCase())
        );
        if (hidden.length) payload.bcc = hidden;
      }
      const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
          "Content-Type": "application/json",
          ...(notificationKey ? { "Idempotency-Key": notificationKey } : {})
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(8000)
      });
      if (!response.ok) {
        throw new Error(`Resend email API returned HTTP ${response.status}`);
      }
      const result = await response.json();
      if (!result.id) throw new Error("Resend did not return a message ID");
      return { messageId: result.id };
    }
  };
  console.log("[mailer] HTTPS email transport configured (Resend)");
} else if (process.env.SMTP_HOST) {
  try {
    mailer = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: process.env.SMTP_SECURE === "true",
      auth: process.env.SMTP_USER ? {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS
      } : undefined
    });
    console.log("[mailer] Email transport configured");

    // Verify connection on startup (very helpful for debugging Gmail/Render)
    mailer.verify(function (error, success) {
      if (error) {
        console.error("[mailer] Connection failed:", error.message);
      } else {
        console.log("[mailer] Server is ready to take messages");
      }
    });
  } catch (e) { console.warn("Mailer setup failed", e.message); }
}

// Diagnostic logs so you can see in Render if the SMTP env vars are actually visible
console.log("[env] SMTP_HOST present:", !!process.env.SMTP_HOST, "value starts with:", process.env.SMTP_HOST ? process.env.SMTP_HOST.substring(0,8) : "N/A");
if (process.env.SMTP_HOST) {
  console.log("[env] SMTP_PORT:", process.env.SMTP_PORT || "(default 587)");
  console.log("[env] SMTP_SECURE:", process.env.SMTP_SECURE || "(default false for 587)");
  console.log("[env] SMTP_USER present:", !!process.env.SMTP_USER);
  console.log("[env] FROM_EMAIL present:", !!process.env.FROM_EMAIL);
}

function simulationPromoText(){
  return "⚡ CLUBHOUSE SIMULATION LAB (FPL) — Read the race before the final whistle. Simulate this GW, compare rivals and plan your next squad: "+clubhouseLink("/?sim=1");
}
function simulationNoticeText(lines){return [...lines,simulationPromoText()].join("\n\n");}
async function sendEmail(to, subject, text) {
  if (!mailer || !to) return false;
  try {
    await mailer.sendMail({
      from: process.env.FROM_EMAIL || ADMIN_EMAIL,
      to,
      subject,
      text: simulationNoticeText([text])
    });
    console.log(`[email] Sent to ${to}: ${subject}`);
    return true;
  } catch (e) {
    console.error("[email] Failed to send:", e.message);
    return false;
  }
}


/* Notification-only feature: disabled until explicit production readiness check.
   No ledger writes, settlement changes, new cron or historical replay. */
const notificationSent = new Set();
// Hash-only receipts are persisted inside the existing backed-up settings collection.
function noticeAlreadySent(key,s) { return notificationSent.has(key) || !!s.settings?.notificationReceipts?.[key]; }
async function rememberNotice(key) {
  notificationSent.add(key);
  const s=await loadStore();
  s.settings.notificationReceipts=s.settings.notificationReceipts||{};
  s.settings.notificationReceipts[key]=nowISO();
  await persistStore();
}
let notificationTail = Promise.resolve();
function notificationHtml({title, label = "OFFICIAL CLUBHOUSE COMMUNICATION", lines = [], stats = [], winner = false, competition = "fpl", url:link}) {
  const esc = value => String(value ?? "").replace(/[&<>"']/g, ch => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[ch]));
  const accent = competition === "ucl" ? "#C8D9FF" : "#E8BE64";
  const bg = competition === "ucl" ? "#0B1742" : "#0A101C";
  const url = link || process.env.RENDER_EXTERNAL_URL || "https://d-league-clubhouse.onrender.com";
  const statHtml = stats.map(([name,value]) => '<td style="padding:12px;background:#18243A;color:white;border:3px solid '+bg+'"><span style="font-size:12px;color:#B6C3D5">'+esc(name)+'</span><br><strong style="font-size:22px;color:'+accent+'">'+esc(value)+'</strong></td>').join("");
  return '<!doctype html><html><body style="margin:0;background:#eef1f5;font-family:Arial,sans-serif"><table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center" style="padding:20px 8px"><table role="presentation" width="100%" style="max-width:580px;background:'+bg+';color:white;border-radius:12px"><tr><td style="padding:26px"><div style="font-weight:bold;font-size:22px">D LEAGUE <span style="color:'+accent+';font-size:12px">CLUBHOUSE</span></div><hr style="border:0;border-top:1px solid #35415B;margin:22px 0"><div style="color:'+accent+';font-size:12px;letter-spacing:2px;text-align:center">'+esc(label)+'</div>'+(winner?'<div style="font-size:68px;text-align:center;padding:12px">&#127942;</div>':'')+'<h1 style="font-size:27px;text-align:center;line-height:1.2">'+esc(title)+'</h1><table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>'+statHtml+'</tr></table>'+lines.map(line=>line?'<p style="color:#DCE4F1;font-size:15px;line-height:1.6">'+esc(line)+'</p>':'').join("")+'<div style="margin:22px 0;padding:16px;border:1px solid #35415B;background:#14251E;border-radius:8px"><div style="font-weight:bold;color:#73F5AE">⚡ CLUBHOUSE SIMULATION LAB (FPL)</div><p style="font-size:14px;color:#DCE4F1">Read the race before the final whistle. Simulate this GW, compare rivals and plan your next squad.</p><a href="'+esc(clubhouseLink("/?sim=1"))+'" style="color:#73F5AE;font-weight:bold">OPEN SIMULATION LAB</a></div><p style="text-align:center;margin:28px 0"><a href="'+esc(url)+'" style="background:'+accent+';color:#101827;font-weight:bold;text-decoration:none;display:inline-block;padding:14px 24px;border-radius:5px">OPEN CLUBHOUSE</a></p><hr style="border:0;border-top:1px solid #35415B"><p style="text-align:center;font-size:12px;color:#AAB7CC">D League Clubhouse | Official competition communication</p></td></tr></table></td></tr></table></body></html>';
}
function notificationMoney(amount) {
  return "₦" + Number(amount).toLocaleString("en-NG", {maximumFractionDigits:2});
}
function notificationSnapshot() {
  // Verify against SQLite, not the mutable memory cache. A skipped/failed persist cannot authorize mail.
  const min = Number(process.env.DLEAGUE_NOTIFICATION_MIN_MANAGERS || 0);
  const minPayments = Number(process.env.DLEAGUE_NOTIFICATION_MIN_PAYMENTS || 0);
  const minLedger = Number(process.env.DLEAGUE_NOTIFICATION_MIN_LEDGER || 0);
  if (!Number.isInteger(minPayments) || minPayments < 1 || !Number.isInteger(minLedger) || minLedger < 1) return null;
  if (!Number.isInteger(min) || min < 1 || !db) return null;
  const read = key => JSON.parse(db.prepare("SELECT value FROM store WHERE key = ?").get(key)?.value || "null");
  const s = {managers:read("managers"),ledger:read("ledger"),payments:read("payments"),scores:read("scores"),settings:read("settings"),beefs:read("beefs"),sponsorships:read("sponsorships")};
  if (!Array.isArray(s.managers) || s.managers.length < min || !Array.isArray(s.ledger) || !Array.isArray(s.payments) || s.payments.length < minPayments || s.ledger.length < minLedger || !Array.isArray(s.scores) || !s.settings?.seasonName) return null;
  return s;
}
// Outgoing-only WhatsApp announcements. Credentials and single allowed group are environment-only.
function whatsappConfig(env=process.env){
  if(env.DLEAGUE_WHATSAPP_ENABLED!=="true")return null;
  const raw=String(env.GREEN_API_URL||"").replace(/\/$/,""),instance=String(env.GREEN_API_INSTANCE_ID||""),token=String(env.GREEN_API_TOKEN||""),group=String(env.GREEN_API_GROUP_ID||""),from=Date.parse(env.DLEAGUE_WHATSAPP_FROM||"");
  if(!/^https:\/\/(?:\d+\.)?api\.greenapi\.com$/.test(raw)||!/^\d+$/.test(instance)||!token||!/^[\da-zA-Z_-]+$/.test(token)||!/^\d+(?:-\d+)?@g\.us$/.test(group)||!Number.isFinite(from)||Date.now()<from)return null;
  return {url:raw,instance,token,group,from};
}
function whatsappKey(s,key,group){return crypto.createHash("sha256").update([s.settings.seasonName,key,group].join("|")).digest("hex");}
function whatsappAlreadyHandled(s,key,config){return !!s.settings.whatsappReceipts?.[whatsappKey(s,key,config.group)];}
let whatsappTail=Promise.resolve();
function queueWhatsAppNotice(key,title,build,at=null){
  const config=whatsappConfig();
  if(DEMO_MODE||!config||(at!==null&&(!Number.isFinite(Date.parse(at))||Date.parse(at)<config.from)))return;
  whatsappTail=whatsappTail.then(async()=>{
    const snap=notificationSnapshot();if(!snap||whatsappAlreadyHandled(snap,key,config))return;
    const lines=await build(snap);if(!Array.isArray(lines)||!lines.length)return;
    const id=whatsappKey(snap,key,config.group),s=await loadStore();
    s.settings.whatsappReceipts=s.settings.whatsappReceipts||{};
    if(s.settings.whatsappReceipts[id])return;
    // Reserve before sending; on ambiguous failure or process interruption, do not blindly resend.
    s.settings.whatsappReceipts[id]={key,status:"sending",at:nowISO()};
    await persistStore();
    const persisted=notificationSnapshot();
    if(persisted?.settings?.whatsappReceipts?.[id]?.status!=="sending"){console.warn("[whatsapp] reservation not persisted");return;}
    let status="unknown",providerId=null;
    try{
      const head=["*DLEAGUE | "+String(title)+"*"];
      const tail=[];
      const max=1200;
      const budget=max-head.join("\n\n").length-tail.join("\n\n").length-4;
      const body=lines.join("\n\n").length>budget?compactRecap(lines,budget):lines;
      const message=[...head,...body,...tail].join("\n\n");
      const response=await fetch(config.url+"/waInstance"+config.instance+"/sendMessage/"+config.token,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({chatId:config.group,message,linkPreview:true}),signal:AbortSignal.timeout(10000),redirect:"error"});
      if(response.ok){const data=await response.json();if(typeof data.idMessage==="string"&&data.idMessage){status="accepted";providerId=data.idMessage;}}
      else if(response.status>=400&&response.status<500)status="rejected";
    }catch{ /* Never log a request URL or token. Unknown delivery requires manual inspection. */ }
    const current=await loadStore();
    current.settings.whatsappReceipts=current.settings.whatsappReceipts||{};
    current.settings.whatsappReceipts[id]={key,status,providerId,at:nowISO()};
    await persistStore();
    console.log("[whatsapp] "+status+" "+key);
  }).catch(()=>console.warn("[whatsapp] announcement failed before send or receipt"));
}
function queueCompetitionNotice(job) {
  const emailCutoff=Date.parse(process.env.DLEAGUE_NOTIFICATIONS_FROM||"");
  const emailEnabled=!!process.env.RESEND_API_KEY&&process.env.DLEAGUE_SETTLEMENT_EMAILS==="true"&&Number.isFinite(emailCutoff)&&Date.now()>=emailCutoff;
  const wa=job.kind==="round"?whatsappConfig():null;
  if(DEMO_MODE||(!emailEnabled&&!wa))return;
  const cutoff=Math.min(emailEnabled?emailCutoff:Infinity,wa?wa.from:Infinity);
  notificationTail = notificationTail.then(async () => {
    const s = notificationSnapshot();
    if (!s) { console.warn("[notifications] skipped: persistence readiness"); return; }
    const ids = new Set(job.entryIds || []);
    const entries = s.ledger.filter(l => ids.has(l.id) && Number.isFinite(Number(l.amount)) && Number(l.amount) >= 0 && (!l.at || (Date.parse(l.at)>=cutoff && (job.kind==="round"&&job.comp==="fpl"||Date.now()-Date.parse(l.at)<(job.kind==="round"?72*3600000:3600000)))));
    if (!entries.length || entries.length !== ids.size) return;
    if(job.kind==="round" && entries.some(l=>!l.at || Date.parse(l.at)<cutoff))return;
    const eligible = comp => s.managers.filter(m=>s.payments.some(p=>p.managerId===m.id && p.competition===comp && p.status==="confirmed"));
    const name = id => s.managers.find(m=>m.id===id)?.displayName || "League manager";
    const totals = new Map();
    for (const l of entries) totals.set(l.managerId,(totals.get(l.managerId)||0)+Number(l.amount));
    let audience = s.managers.filter(m=>totals.has(m.id) || (job.audience || []).includes(m.id));
    let scores = [];
    let comp = job.comp || "fpl";
    const emailDone=!emailEnabled||eligible(comp).every(m=>noticeAlreadySent("dleague-"+crypto.createHash("sha256").update([s.settings.seasonName,job.kind,job.key,String(m.email||"").trim().toLowerCase()].join("|")).digest("hex"),s));
    if(job.kind==="round"&&emailDone&&(!wa||entries.some(l=>!Number.isFinite(Date.parse(l.at))||Date.parse(l.at)<wa.from)||whatsappAlreadyHandled(s,"round:"+job.key,wa)))return;
    let label = job.label;
    let h2hResults=new Map(),nextDeadline=null,weeklyExtras=null,recap=null;
    if (job.kind==="season") {
      if(comp==="fpl") {
        const official=await safeFetchJSON(FPL_BASE+"/bootstrap-static/");
        if(!official?.events?.some(e=>e.id===38&&e.finished))return;
      } else {
        // No public UEFA fantasy results feed. Require final admin scores for every paid participant.
        if(!eligible("ucl").length||!eligible("ucl").every(m=>s.scores.some(sc=>sc.managerId===m.id&&sc.competition==="ucl"&&Number(sc.round)===17&&sc.isFinal===true&&sc.source==="manual-admin"&&!sc.simulated&&typeof sc.points==="number")))return;
      }
    }
    if (job.kind === "round") {
      const floor = Number(process.env[comp==="ucl"?"DLEAGUE_FIRST_UCL_MD":"DLEAGUE_FIRST_FPL_GW"] || 0);
      if (!Number.isInteger(floor) || floor<1 || job.round<floor) return;
    }
    if (job.kind === "round") {
      audience = eligible(comp);
      if (!audience.length || [...totals.keys()].some(id=>!audience.some(m=>m.id===id))) return;
      // FPL requires independently verified official finality; UCL uses the admin-entered final-score workflow.
      if (comp === "fpl") {
        const official = await safeFetchJSON(FPL_BASE + "/bootstrap-static/");
        if (!official?.events?.some(e=>e.id===job.round && officialFplFinal(e))) return;
        weeklyExtras=weeklyResultDetails(s,job.round);
        if(!weeklyExtras.ready){console.warn("[notifications] awaiting side-contest results for GW"+job.round);return;}
        nextDeadline=official.events.filter(e=>e.id>job.round&&Date.parse(e.deadline_time)>Date.now()).sort((a,b)=>a.id-b.id)[0]||null;
        // Supplemental data failure cannot block a financial settlement or its core recap.
        try{recap=await fetchRecapCompetition(s,job.round,official.events);}catch(e){console.warn("[notifications] supplemental recap unavailable");}
        const league=String(s.settings.leagueIds?.fplH2h||"");
        if(/^[1-9]\d*$/.test(league)){
          const map=new Map(eligible("fpl").filter(m=>m.fpl?.teamId).map(m=>[String(m.fpl.teamId),m]));
          let complete=false;
          for(let page=1;page<=20;page++){
            const data=await safeFetchJSON(FPL_BASE+"/leagues-h2h-matches/league/"+league+"/?event="+job.round+"&page="+page);
            if(!data||!Array.isArray(data.results)||typeof data.has_next!=="boolean")break;
            for(const match of data.results){
              if(Number(match.event)!==job.round||!Number.isFinite(match.entry_1_points)||!Number.isFinite(match.entry_2_points))continue;
              const a=map.get(String(match.entry_1_entry)),b=map.get(String(match.entry_2_entry));
              if(a)h2hResults.set(a.id,{name:b?.displayName||match.entry_2_name||"Opponent",own:match.entry_1_points,other:match.entry_2_points});
              if(b)h2hResults.set(b.id,{name:a?.displayName||match.entry_1_name||"Opponent",own:match.entry_2_points,other:match.entry_1_points});
            }
            if(!data.has_next){complete=true;break;}
          }
          if(!complete){console.warn("[notifications] H2H not ready, defer combined GW email");return;}
        }
      }
      const byId = new Map();
      for (const m of audience) {
        const rows = s.scores.filter(sc=>sc.managerId===m.id && sc.competition===comp && Number(sc.round)===job.round && sc.isFinal===true && !sc.simulated && typeof sc.points==="number");
        if (rows.length !== 1) { console.warn("[notifications] skipped: incomplete final scores"); return; }
        byId.set(m.id,rows[0].points);
      }
      scores = [...byId.values()];
      const max = Math.max(...scores);
      if (audience.some(m=>(byId.get(m.id)===max)!==totals.has(m.id))) { console.warn("[notifications] skipped: ledger and final scores differ"); return; }
      label = (comp==="ucl"?"UCL MATCHDAY ":"FPL GAMEWEEK ")+job.round;
      job.points = byId;
    }
    const result = [...totals].map(([id,amount])=>{
      const mgr=s.managers.find(m=>m.id===id);
      const club=comp==="ucl"?mgr?.uclClubName:mgr?.fplClubName;
      const pts=job.points?.get(id);
      const award=["season","sponsored","preset"].includes(job.kind)?entries.filter(l=>l.managerId===id).map(l=>l.note||l.type).join(", "):"";
      return name(id)+(club?" ("+club+")":"")+(pts!==undefined?" — "+pts+" pts":"")+(award?" — "+award:"")+" — "+notificationMoney(amount);
    }).join("; ");
    if(wa&&job.kind==="round"&&entries.every(l=>Date.parse(l.at)>=wa.from)){
      const lines=["🏆 Weekly pot: "+result];
      if(comp==="fpl"){
        if(recap){
          lines.push("Classic top 3: "+recapPodium(recap.classic,false,null,recap.managers).slice(1).join("; "));
          lines.push("H2H top 3: "+recapPodium(recap.h2h,true,null,recap.managers).slice(1).join("; "));
          lines.push("Cup: "+recap.cupLines(null).slice(1,2).join(" "));
        }
        const side=shortWeeklyPrizeLines(s,job.round);
        lines.push(...side);
        if(nextDeadline){
          lines.push("GW"+nextDeadline.id+" deadline: "+new Date(nextDeadline.deadline_time).toLocaleString("en-GB",{timeZone:"Africa/Lagos",timeZoneName:"short"}));
          const next=(s.settings.predictions||[]).find(p=>Number(p.round)===nextDeadline.id&&p.status==="open"&&Date.parse(p.deadlineAt)>Date.now());
          if(next&&!predictionsPausedForNotice(s))lines.push("Next prediction: "+notificationMoney(next.prize)+" prize. Enter in Clubhouse.");
        }
      }
      lines.push(clubhouseLink());queueWhatsAppNotice("round:"+job.key,label+" — RESULTS",async()=>lines,entries[0].at);
    }
    if(!emailEnabled||entries.some(l=>l.at&&Date.parse(l.at)<emailCutoff))return;
    const seenEmails = new Set();
    // Each email is private; no recipient list exposure or commissioner BCC.
    for (const m of audience) {
      if (!m.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(m.email)) continue;
      const email = m.email.trim().toLowerCase();
      if (seenEmails.has(email)) continue;
      seenEmails.add(email);
      const key = "dleague-" + crypto.createHash("sha256").update([s.settings.seasonName,job.kind,job.key,email].join("|")).digest("hex");
      if (noticeAlreadySent(key,s)) continue;
      const won = totals.has(m.id);
      const points = job.points?.get(m.id);
      const title = won ? (job.kind==="season" || job.kind==="sponsored" || job.kind==="preset" ? "CONGRATULATIONS ON YOUR AWARD!" : totals.size>1 ? "YOU ARE A JOINT WINNER!" : "CONGRATULATIONS, CHAMPION!") : "OFFICIAL RESULTS";
      const lines = ["Hello "+(m.displayName||"Manager")+",",label+" has been settled.", (job.kind==="season"?"Award recipients": "Winner"+(totals.size>1?"s":""))+": "+result+".",won?"Your prize of "+notificationMoney(totals.get(m.id))+" is credited to your DLeague ledger, not a bank transfer.":"Congratulations to the winner(s). Check the Clubhouse for details."];
      const stats = [];
      if (points !== undefined) {
        stats.push(["YOUR SCORE",points+" pts"],["ROUND RANK",String(1+scores.filter(p=>p>points).length)]);
        lines.push("Gap to top score: "+(Math.max(...scores)-points)+" points.");
        const club = comp==="ucl" ? m.uclClubName || m.ucl?.clubName : m.fplClubName || m.fpl?.clubName;
        if (club) lines.splice(1,0,"Club: "+club);
      }
      if(job.kind==="round"&&comp==="fpl"){
        const h=h2hResults.get(m.id);
        if(h)lines.push("Official H2H: "+(h.own>h.other?"WIN":h.own<h.other?"LOSS":"DRAW")+" against "+h.name+" ("+h.own+"–"+h.other+").");
        else lines.push("No completed official H2H pairing recorded for you.");
        if(recap){lines.push(...recapPodium(recap.classic,false,m.id,recap.managers),...recapPodium(recap.h2h,true,m.id,recap.managers),...recap.cupLines(m.id));}
        else lines.push("Classic league, H2H standings and cup updates currently unavailable.");
        lines.push(...weeklyExtras.linesFor(m.id));
        if(scores.length)stats.push(["DLEAGUE AVG",(scores.reduce((sum,p)=>sum+p,0)/scores.length).toFixed(1)+" pts"]);
        const kinds=[["weekly_win","Weekly pot"],["beef_win","Beef winnings"],["prediction_win","Prediction winnings"],["award_win","Sponsored awards"]];
        let earnings=0;
        lines.push("💰 YOUR GAMEWEEK PRIZE CREDITS");
        for(const [type,label] of kinds){
          const amount=s.ledger.filter(l=>l.managerId===m.id&&l.competition==="fpl"&&Number(l.round)===job.round&&(l.type===type||type==="beef_win"&&l.type==="beef_win_reversal")&&Number.isFinite(l.amount)).reduce((sum,l)=>sum+l.amount,0);
          earnings+=amount;lines.push(label+": "+notificationMoney(amount));
        }
        lines.push("Total net recorded prize credits: "+notificationMoney(earnings)+".");
        if(nextDeadline)lines.push("Next deadline — GW"+nextDeadline.id+": "+new Date(nextDeadline.deadline_time).toLocaleString("en-GB",{timeZone:"Africa/Lagos",timeZoneName:"short"})+".");
        lines.push(...upcomingPredictionReminder(s,nextDeadline,m.id));
      }
      if(won) stats.push(["PRIZE CREDITED",notificationMoney(totals.get(m.id))]);
      if(job.kind==="round"&&comp==="fpl"&&lines.join("\n\n").length>5500)lines.splice(0,lines.length,...compactRecap(lines,5500));
      const subject = job.kind==="round"&&comp==="fpl"?"🏆 DLeague | GW"+job.round+" — The Final Whistle: Winners, Beefs, H2H & Next GW":won ? "🏆 DLeague | "+label+" — Winner" : "DLeague | "+label+" — Official results";
      try {
        await mailer.sendMail({to:m.email,subject,text:simulationNoticeText(lines),html:notificationHtml({title,label,lines,stats,winner:won,competition:comp}),notificationKey:key});
        await rememberNotice(key);
        console.log("[notifications] accepted "+key);
      } catch(e) { console.warn("[notifications] send failed "+key+" "+String(e.message).slice(0,120)); }
      // Stay below the default sending-rate limit. Never wait inside the financial transaction.
      await new Promise(resolve=>setTimeout(resolve,600));
    }
  }).catch(e=>console.warn("[notifications] job failed:",String(e.message).slice(0,150)));
}
function queueNewLedgerNotice(s, before, job, allowedTypes) {
  try {
    const entryIds = (s.ledger||[]).filter(l=>!before.has(l.id) && allowedTypes.includes(l.type) && (job.kind!=="beef"||l.beefId===job.key)).map(l=>l.id);
    if(entryIds.length) queueCompetitionNotice({...job,entryIds});
  } catch(e) { console.warn("[notifications] enqueue skipped"); }
}
function notificationLedgerIds(s) { return new Set((s.ledger||[]).map(l=>l.id)); }
function clubhouseLink(hash=""){return (process.env.RENDER_EXTERNAL_URL||"https://d-league-clubhouse.onrender.com").replace(/\/$/,"")+(hash||"");}
// Notification-only official standings and private league cup adapter; no settlement or bracket mutations.
const recapName=v=>String(v||"Manager").replace(/[\r\n*]/g," ").slice(0,65);
function recapPodium(data,h2h,managerId,managerMap){
  const rows=data?.standings?.results;
  const title=h2h?"⚔️ H2H LEAGUE — TOP 3":"🏆 CLASSIC LEAGUE — TOP 3";
  if(!Array.isArray(rows)||!rows.length)return [title,"Official standings unavailable; see Clubhouse."];
  const valid=rows.filter(r=>Number.isFinite(r.rank)&&Number.isFinite(r.total));
  if(valid.length!==rows.length)return [title,"Official standings unavailable; see Clubhouse."];
  const sorted=valid.slice().sort((a,b)=>a.rank-b.rank);
  const podium=sorted.slice(0,3).map(r=>r.rank+". "+recapName(managerMap.get(String(r.entry))?.displayName||r.entry_name||r.player_name)+" — "+r.total+" pts");
  const own=managerId?sorted.find(r=>managerMap.get(String(r.entry))?.id===managerId):null;
  return [title,...podium,...(own?["Your position: #"+own.rank+" — "+own.total+" pts."]:[])];
}
async function fetchRecapCompetition(s,round,events,fetchJSON=safeFetchJSON){
  const ids=s.settings.leagueIds||{},valid=id=>/^[1-9]\d*$/.test(String(id||""));
  const managers=new Map(s.managers.filter(m=>valid(m.fpl?.teamId)).map(m=>[String(m.fpl.teamId),m]));
  const table=(id,type)=>valid(id)?fetchJSON(FPL_BASE+"/"+type+"/"+id+"/standings/",6000):Promise.resolve(null);
  const [classic,h2h,status]=await Promise.all([table(ids.fplClassic,"leagues-classic"),table(ids.fplH2h,"leagues-h2h"),valid(ids.fplClassic)?fetchJSON(FPL_BASE+"/league/"+ids.fplClassic+"/cup-status/",6000):Promise.resolve(null)]);
  const cupId=classic?.league?.cup_league;
  const qualification=Number(status?.qualification_event);
  const confirmedStart=Number.isInteger(qualification)&&qualification>0&&qualification<38?qualification+1:null;
  const count=classic?.standings?.has_next===false&&Array.isArray(classic.standings.results)?classic.standings.results.length:null;
  const estimated=count>=2&&count<=2**38?39-Math.ceil(Math.log2(count)):null;
  const start=confirmedStart||estimated;
  const title="🏅 DLEAGUE CUP";
  const base=[title];
  const empty=(note)=>({classic,h2h,managers,cupLines:()=>[...base,note]});
  if(classic?.league?.has_cup===false)return empty("Cup not enabled in official league; start TBC.");
  if(!valid(cupId)){
    if(start&&round<start)return empty((confirmedStart?"Scheduled":"Projected")+" start: GW"+start+" ("+(start-round)+" GWs to go). Final: GW38.");
    return empty("Official cup draw / start not confirmed. Final scheduled for GW38.");
  }
  // Use only the cup league ID from official Classic metadata, never the global cup or demo bracket.
  async function matches(gw){
    const rows=[];
    for(let page=1;page<=20;page++){
      const d=await fetchJSON(FPL_BASE+"/leagues-h2h-matches/league/"+cupId+"/?event="+gw+"&page="+page,6000);
      if(!Array.isArray(d?.results)||typeof d.has_next!=="boolean")return null;
      if(d.results.some(m=>Number(m.event)!==gw))return null;
      rows.push(...d.results);
      if(!d.has_next)return rows;
    }
    return null;
  }
  if(start&&round<start-1)return empty((confirmedStart?"Scheduled":"Projected")+" start: GW"+start+" ("+(start-round)+" GWs to go). Final: GW38.");
  const [current,next]=await Promise.all([matches(round),round<38?matches(round+1):Promise.resolve([])]);
  const key=v=>valid(v)?String(v):null;
  const label=(m,side)=>recapName(managers.get(key(m["entry_"+side+"_entry"]))?.displayName||m["entry_"+side+"_name"]||"Opponent");
  const isBye=(m,side)=>!key(m["entry_"+side+"_entry"])&&/^bye$/i.test(String(m["entry_"+side+"_name"]||"").trim());
  const result=m=>{
    const winner=key(m.winner),a=key(m.entry_1_entry),b=key(m.entry_2_entry);
    if(!winner||winner!==a&&winner!==b)return null;
    const side=winner===a?1:2,other=side===1?2:1;
    if(!key(m["entry_"+other+"_entry"])&&!isBye(m,other))return null;
    const scores=Number.isFinite(m.entry_1_points)&&Number.isFinite(m.entry_2_points)?m["entry_"+side+"_points"]+"–"+m["entry_"+other+"_points"]:null;
    if(!scores&&!isBye(m,other))return null;
    return {winner,loser:key(m["entry_"+other+"_entry"]),winnerName:label(m,side),loserName:label(m,other),score:scores,bye:isBye(m,other),tied:Number.isFinite(m.entry_1_points)&&m.entry_1_points===m.entry_2_points,m};
  };
  const complete=Array.isArray(current)&&current.length>0&&current.every(m=>result(m));
  const resolved=complete?current.map(result):[];
  const earlier=[];
  if(complete&&start&&round>start){
    const previous=await Promise.all(Array.from({length:Math.min(6,round-start)},(_,i)=>matches(round-i-1)));
    for(const rows of previous)if(Array.isArray(rows)&&rows.length&&rows.every(m=>result(m)))earlier.push(...rows.map(result));
  }
  const nextRows=Array.isArray(next)?next:[];
  const findNext=id=>nextRows.find(m=>key(m.entry_1_entry)===id||key(m.entry_2_entry)===id);
  const nextText=id=>{
    const m=findNext(id);if(!m)return "Next draw not yet confirmed.";
    const other=key(m.entry_1_entry)===id?2:1;
    return isBye(m,other)?"GW"+(round+1)+": confirmed bye.":key(m["entry_"+other+"_entry"])?"GW"+(round+1)+" opponent: "+label(m,other)+".":"Next draw not yet confirmed.";
  };
  return {classic,h2h,managers,cupLines(managerId){
    if(!complete){
      const upcoming=managerId?[...managers].find(([,m])=>m.id===managerId)?.[0]:null;
      if(start&&round<start)return [...base,(confirmedStart?"Scheduled":"Projected")+" start: GW"+start+". Final: GW38.",...(upcoming&&findNext(upcoming)?[nextText(upcoming)]:[])];
      return [...base,"Official cup results / draw not yet confirmed.",...(upcoming&&findNext(upcoming)?[nextText(upcoming)]:[])];
    }
    if(round===38&&resolved.length===1){
      const r=resolved[0];
      const id=managerId?[...managers].find(([,m])=>m.id===managerId)?.[0]:null;
      return [...base,"🏆 CUP CHAMPION: "+r.winnerName+" | Runner-up: "+r.loserName+" | "+r.score+(r.tied?" (official tie-break)":""),...(id===r.winner?["Congratulations — you are the cup champion!"]:id===r.loser?["You finished as cup runner-up."]:[])];
    }
    if(!managerId)return [...base,"GW"+round+": "+resolved.length+" ties resolved; "+resolved.filter(r=>r.loser).length+" eliminated.",...resolved.slice(0,3).map(r=>r.winnerName+(r.bye?" — bye": " advances vs "+r.loserName+" ("+r.score+")")), ...(resolved.length>3?["More cup results in official FPL."]:[]),nextRows.length?"Next draw available in FPL.":"Next draw pending."];
    const id=[...managers].find(([,m])=>m.id===managerId)?.[0];
    const r=resolved.find(r=>r.winner===id||r.loser===id);
    if(r?.winner===id)return [...base,r.bye?"You advanced via a confirmed bye.":"YOU ADVANCE! "+r.winnerName+" defeated "+r.loserName+" ("+r.score+(r.tied?", official tie-break":"")+").",nextText(id)];
    if(r?.loser===id)return [...base,"Cup journey ends this round. "+r.winnerName+" defeated "+r.loserName+" ("+r.score+(r.tied?", official tie-break":"")+")."];
    const pastLoss=earlier.find(r=>r.loser===id);
    if(pastLoss)return [...base,"Previously eliminated in GW"+pastLoss.m.event+" by "+pastLoss.winnerName+" ("+pastLoss.score+")."];
    return [...base,"No confirmed cup result for your entry this GW.",...(findNext(id)?[nextText(id)]:[])];
  }};
}
function compactRecap(lines,max=3500){
  // Keep all headings and essential sections; shorten only oversized line groups, then link out.
  const clean=lines.map(x=>String(x||"").replace(/[\r\n]+/g," "));
  if(clean.join("\n\n").length<=max)return clean;
  const footer="Full details: "+clubhouseLink();
  // Prefer complete lines, retain the deadline and links, and cap the actual result.
  const critical=x=>/^[🏆⚔️🔥🎯💎💰📊🏅🚨]/u.test(x)||/^Next deadline|^Total net|^Your position|^https?:/i.test(x);
  const selected=clean.map((x,i)=>({x,i,priority:critical(x)?0:1}));
  let budget=max-footer.length-4;
  const kept=[];
  for(const item of selected.sort((a,b)=>a.priority-b.priority||a.i-b.i)){
    if(budget<48)break;
    const limit=Math.min(item.priority===0?320:210,budget-2);
    const x=item.x.length>limit?item.x.slice(0,limit-1)+"…":item.x;
    kept.push({x,i:item.i});budget-=x.length+2;
  }
  return [...kept.sort((a,b)=>a.i-b.i).map(x=>x.x),footer];
}
function shortWeeklyPrizeLines(s,round){
  const names=id=>s.managers.find(m=>m.id===id)?.displayName||"Manager";
  const lines=[];
  for(const p of (s.settings.predictions||[]).filter(p=>Number(p.round)===round&&p.status==="settled")){
    const winners=(p.winners||[]).map(w=>names(w.managerId)+" "+notificationMoney(w.amount)).join("; ");
    lines.push("🎯 Prediction: "+(winners||"No winner")+(p.answer?" ("+p.answer+")":""));
  }
  for(const [label,type] of [["Beefs","beef_win"],["Sponsored","award_win"]]){
    const amounts=new Map();
    for(const l of s.ledger||[])if(l.competition==="fpl"&&Number(l.round)===round&&(l.type===type||(type==="beef_win"&&l.type==="beef_win_reversal"))&&Number.isFinite(l.amount))amounts.set(l.managerId,(amounts.get(l.managerId)||0)+l.amount);
    const winners=[...amounts].filter(([,amount])=>amount>0).map(([id,amount])=>names(id)+" "+notificationMoney(amount));
    if(winners.length)lines.push(label+": "+winners.join("; "));
  }
  if(predictionsPausedForNotice(s))lines.push("🎯 Predictions are suspended; no new prediction prize is announced.");
  return lines;
}
function predictionsPausedForNotice(s){
  return PREDICTIONS_DISABLED || !!s.settings?.predictionsDisabled;
}
function weeklyResultDetails(s,round){
  const name=id=>s.managers.find(m=>m.id===id)?.displayName||"Manager";
  const beefs=(s.beefs||[]).filter(b=>Number(b.joinDeadline)===round);
  const preds=(s.settings.predictions||[]).filter(p=>Number(p.round)===round&&p.status!=="superseded");
  const sponsors=(s.sponsorships||[]).filter(sp=>Number(sp.round)===round&&sp.target!=="prediction-week");
  const paidBeef=b=>Object.keys(b.paidBy||{}).filter(id=>Number(b.paidBy[id]?.amount)>=Number(b.stake)).length>=2;
  const ready=!beefs.some(b=>b.autoSettle&&b.status==="accepted"&&paidBeef(b))&&!preds.some(p=>p.metric&&!predictionsPausedForNotice(s)&&!["settled","suspended","cancelled","declined"].includes(p.status))&&!sponsors.some(sp=>sp.status==="active"&&Number.isFinite(sp.netAmount));
  return {ready,linesFor(managerId){
    const lines=["🔥 BEEF RESULTS"];
    if(!beefs.length)lines.push("No beefs for this gameweek.");
    for(const b of beefs){
      const credits=s.ledger.filter(l=>l.type==="beef_win"&&l.beefId===b.id&&Number(l.round)===round&&(!b.settlementId||l.settlementId===b.settlementId));
      const category=b.category==="cap-clutch"?"Captain Clutch — most captain points":b.category;
      const result=b.status==="settled"?(credits.map(l=>name(l.managerId)+" — "+notificationMoney(l.amount)).join("; ")||b.winner||"Settled; see Clubhouse"):["cancelled","declined"].includes(b.status)?b.status:"Awaiting resolution; no result announced.";
      const personal=managerId&&Object.keys(b.paidBy||{}).includes(managerId)?(credits.some(l=>l.managerId===managerId)?" You won.":" You participated."):"";
      lines.push(category+" ("+name(b.proposerId)+"): "+result+"."+personal);
      if(b.status==="settled"&&b.category==="cap-clutch"){
        const paid=Object.keys(b.paidBy||{}).filter(id=>Number(b.paidBy[id]?.amount)>=Number(b.stake));
        const details=paid.map(id=>{
          const sc=(s.scores||[]).find(x=>x.managerId===id&&x.competition==="fpl"&&Number(x.round)===round&&x.isFinal&&x.source==="official-fpl"&&!x.simulated);
          const cap=(sc?.picks||sc?.extra?.picks||[]).find(p=>p.multiplier>1);
          return cap&&Number.isFinite(cap.points)?name(id)+": "+(cap.name||"Captain")+" — "+cap.points+" raw FPL pts ("+(cap.points*cap.multiplier)+" captaincy pts)":null;
        });
        if(details.length&&details.every(Boolean))lines.push("Captaincy showdown: "+details.join("; ")+".");
        if(Number.isFinite(Number(b.prizePot)))lines.push("Distributable beef pot: "+notificationMoney(b.prizePot)+".");
      }
    }
    lines.push("🎯 PREDICTION RESULTS");
    if(!preds.length)lines.push(predictionsPausedForNotice(s)?"Predictions are suspended.":"No prediction for this gameweek.");
    for(const p of preds){
      if(p.status!=="settled"){
        const outcome=predictionsPausedForNotice(s)||p.status==="suspended"?"suspended; no prize announced.": ["cancelled","declined"].includes(p.status)?p.status+"; no prize announced.":"awaiting resolution.";
        lines.push(p.title+" — "+outcome);continue;
      }
      const vote=managerId?(p.votes||[]).find(v=>v.managerId===managerId):null;
      const winners=(p.winners||[]).map(w=>name(w.managerId)+" — "+notificationMoney(w.amount)).join("; ");
      lines.push(p.title+" — "+(p.answer?"Correct answer: "+p.answer+". ":"")+(winners?"Winners: "+winners:"No correct prediction; no prize awarded.")+(vote?" Your entry: "+vote.text+".":""));
    }
    lines.push("💎 SPONSORED AWARDS");
    if(!sponsors.length)lines.push("No sponsored awards for this gameweek.");
    for(const sp of sponsors){
      const credits=s.ledger.filter(l=>l.type==="award_win"&&l.sponsorshipId===sp.id);
      lines.push(sp.target+(sp.sponsor?" — sponsored by "+sp.sponsor:"")+" — "+(credits.length?credits.map(l=>name(l.managerId)+" — "+notificationMoney(l.amount)).join("; "):sp.status==="settled"?"Settled; see Clubhouse":"Awaiting resolution."));
    }
    return lines;
  }};
}
// Add a personalized reminder to the existing settlement email, not another send.
function upcomingPredictionReminder(s,nextDeadline,managerId,now=Date.now()){
  if(predictionsPausedForNotice(s))return [];
  if(!nextDeadline||!Number.isFinite(Date.parse(nextDeadline.deadline_time))||Date.parse(nextDeadline.deadline_time)<=now)return [];
  const p=(s.settings.predictions||[]).find(x=>Number(x.round)===Number(nextDeadline.id)&&x.status==="open"&&Date.parse(x.deadlineAt)>now);
  if(!p)return [];
  const submitted=(p.votes||[]).some(v=>v.managerId===managerId);
  const deadline=new Date(Math.min(Date.parse(nextDeadline.deadline_time),Date.parse(p.deadlineAt))).toLocaleString("en-GB",{timeZone:"Africa/Lagos",timeZoneName:"short"});
  return ["NEXT GAMEWEEK — GW"+p.round+" PREDICTION IS OPEN",p.title,"Prize: "+notificationMoney(p.prize)+". Entries close: "+deadline+".",submitted?"Your prediction is already recorded. No action needed unless you want to update it before the deadline.":"You have not entered yet. Submit your exact answer before the official deadline: "+clubhouseLink("/?prediction=1#prediction-week")];
}
function queuePredictionLaunch(pred){
  if (PREDICTIONS_DISABLED) return;
  if(!pred?.id||!pred.round||pred.status!=="open"||entryDeadlinePassed(pred.round,pred.deadlineAt))return;
  queueWhatsAppNotice("prediction-launch:"+pred.id,"GW"+pred.round+" PREDICTION IS LIVE",async s=>{
    const p=(s.settings.predictions||[]).find(x=>x.id===pred.id);if(!p||p.status!=="open"||entryDeadlinePassed(p.round,p.deadlineAt))return [];
    return [p.title,"Prize: "+notificationMoney(p.prize),...(p.replaces?["This replaces the earlier question. Submit a fresh entry."]:[]),p.answerType?"Enter an exact answer.": "Options: "+(p.options||[]).join(" / "),"Closes: "+new Date(p.deadlineAt).toLocaleString("en-GB",{timeZone:"Africa/Lagos",timeZoneName:"short"}),clubhouseLink("/?prediction=1#prediction-week")];
  });
  queueInformationalNotice({key:"prediction-launch:"+pred.id,build:async s=>{
    const p=(s.settings.predictions||[]).find(x=>x.id===pred.id);
    if(!p||p.status!=="open"||entryDeadlinePassed(p.round,p.deadlineAt))return [];
    const url=clubhouseLink("/?prediction=1#prediction-week");
    return paidNoticeManagers(s,"fpl").map(m=>({email:m.email,title:"PREDICTION OF THE WEEK IS LIVE",label:"FPL GAMEWEEK "+p.round,subject:"DLeague | GW"+p.round+" prediction is live",url,lines:["Hello "+m.displayName+",",p.title,...(p.replaces?["This replaces the earlier prediction. Previous entries are archived; please submit a fresh answer."]:[]),p.answerType?"Enter an exact "+(p.answerType==="score"?"score (home–away)":p.answerType==="number"?"number":p.answerType+" name from the searchable list")+".": "Options: "+(p.options||[]).join(" | "),"Prize: "+notificationMoney(p.prize)+" (shared among correct entries).","Closes: "+new Date(p.deadlineAt).toLocaleString("en-GB",{timeZone:"Africa/Lagos",timeZoneName:"short"}),"Submit your prediction before the official FPL deadline: "+url]}));
  }});
}
function queueParticipantResult(key, audience, title, lines, kind="result"){
  queueInformationalNotice({key,build:async s=>s.managers.filter(m=>audience.includes(m.id)).map(m=>({email:m.email,title,label:kind==="prediction"?"PREDICTION OF THE WEEK":"BEEF RESULT",subject:"DLeague | "+title,lines:["Hello "+m.displayName+",",...lines]}))},true);
}
function queueCommunityNotice(key,title,lines,hash=""){
  if(/^(sponsor|boost|beef-created):/.test(key))queueWhatsAppNotice("community:"+key,title,async()=>[...lines,clubhouseLink(hash)],nowISO());
  queueInformationalNotice({key,build:async s=>s.managers.filter(m=>m.email&&m.communityEmails!==false).map(m=>({email:m.email,title,label:"CLUBHOUSE NEWS",subject:"DLeague | "+title,lines:["Hello "+m.displayName+",",...lines,"Open Clubhouse: "+clubhouseLink(hash)],url:clubhouseLink(hash)}))});
}
let adminMailDraining=false;
async function queueAdminEvent(key,subject,lines,backup=false){
  if(DEMO_MODE||!mailer)return;
  const s=await loadStore();
  s.settings.adminEmailOutbox=s.settings.adminEmailOutbox||{};
  s.settings.adminEmailReceipts=s.settings.adminEmailReceipts||{};
  if(s.settings.adminEmailReceipts[key])return;
  if(!s.settings.adminEmailOutbox[key]){
    s.settings.adminEmailOutbox[key]={subject,lines,backup,at:nowISO()};
    await persistStore();
  }
  setImmediate(()=>drainAdminMail().catch(e=>console.warn("[admin mail]",e.message)));
}
async function queueAdminBackup(key){
  return queueAdminEvent("backup:"+key,"DLeague | Backup — "+key,["A new verified Clubhouse export is attached. Keep this file private; it contains sensitive account and financial records."],true);
}
async function drainAdminMail(){
  if(DEMO_MODE||!mailer||adminMailDraining)return;
  adminMailDraining=true;
  try{
    const s=await loadStore();
    const pending=s.settings.adminEmailOutbox||{};
    for(const [key,job] of Object.entries(pending)){
      try{
        const id="dleague-admin-"+crypto.createHash("sha256").update(key).digest("hex");
        const attachments=[];
        if(job.backup){
          if(!db)throw Error("SQLite unavailable");
          const snap={};
          for(const row of db.prepare("SELECT key,value FROM store").all())snap[row.key]=JSON.parse(row.value);
          validateSnapshot(snap,s);
          const counts=snapshotCounts(snap);
          for(const [kind,name] of [["managers","MANAGERS"],["payments","PAYMENTS"],["ledger","LEDGER"]]){
            const floor=Number(process.env["DLEAGUE_NOTIFICATION_MIN_"+name]||0);
            if(floor>0&&counts[kind]<floor)throw Error("Backup below configured "+kind+" readiness floor");
          }
          // Export goes only to the configured private commissioner account, never the community.
          attachments.push({filename:"d-league-export-"+key.replace(/[^a-zA-Z0-9_-]/g,"-")+".json",content:Buffer.from(JSON.stringify(snap,null,2))});
        }
        await mailer.sendMail({from:process.env.FROM_EMAIL||ADMIN_EMAIL,to:ADMIN_EMAIL,subject:job.subject,text:job.lines.join("\n\n"),attachments,notificationKey:id});
        s.settings.adminEmailReceipts=s.settings.adminEmailReceipts||{};
        s.settings.adminEmailReceipts[key]=nowISO();
        delete pending[key];
        await persistStore();
      }catch(e){console.warn("[admin mail] deferred "+key+" "+String(e.message).slice(0,140));}
    }
  }finally{adminMailDraining=false;}
}


/* Non-financial communications use their own switch and never change the league.
   In production, enable only after the same persistence and dedupe review. */
function queueInformationalNotice(job,settlement=false) {
  if (DEMO_MODE || !process.env.RESEND_API_KEY || process.env[settlement?"DLEAGUE_SETTLEMENT_EMAILS":"DLEAGUE_INFORMATIONAL_EMAILS"] !== "true") return;
  const cutoff=Date.parse(process.env.DLEAGUE_NOTIFICATIONS_FROM||"");
  if(!Number.isFinite(cutoff)||Date.now()<cutoff) return;
  notificationTail=notificationTail.then(async()=>{
    const s=notificationSnapshot();
    if(!s)return;
    const items=await job.build(s);
    const sent=new Set();
    for(const item of items||[]){
      const email=String(item.email||"").trim().toLowerCase();
      if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||sent.has(email))continue;
      sent.add(email);
      const key="dleague-"+crypto.createHash("sha256").update([s.settings.seasonName,job.key,email].join("|")).digest("hex");
      if(noticeAlreadySent(key,s))continue;
      try{
        await mailer.sendMail({to:email,subject:item.subject,text:simulationNoticeText(item.lines),html:notificationHtml(item),notificationKey:key});
        await rememberNotice(key);
        console.log("[notifications] accepted "+key);
      }catch(e){console.warn("[notifications] send failed "+key);}
      await new Promise(resolve=>setTimeout(resolve,600));
    }
  }).catch(e=>console.warn("[notifications] informational job failed"));
}
function paidNoticeManagers(s,comp){
  return s.managers.filter(m=>s.payments.some(p=>p.managerId===m.id&&p.competition===comp&&p.status==="confirmed"));
}
function queueFplInformational(events){
  // Weekly results already include H2H and the next deadline. Do not send two additional emails.
  // Retry only recent, post-cutoff settled rounds; original receipt key prevents duplicate mail.
  const emailCutoff=Date.parse(process.env.DLEAGUE_NOTIFICATIONS_FROM||"");
  const wa=whatsappConfig();
  const cutoff=Math.min(Number.isFinite(emailCutoff)?emailCutoff:Infinity,wa?wa.from:Infinity);
  const floor=Number(process.env.DLEAGUE_FIRST_FPL_GW||0);
  if(!Number.isFinite(cutoff)||floor<1)return;
  const s=getStore();
  for(const e of events.filter(e=>officialFplFinal(e)&&e.id>=floor)){
    const rows=(s.ledger||[]).filter(l=>l.type==="weekly_win"&&l.competition==="fpl"&&Number(l.round)===e.id&&Date.parse(l.at)>=cutoff);
    if(!rows.length)continue;
    queueCompetitionNotice({kind:"round",key:"fpl:"+e.id,comp:"fpl",round:e.id,entryIds:rows.map(l=>l.id)});
  }
}

function queueMonthlyWalletNotice(){
  if(process.env.DLEAGUE_MONTHLY_STATEMENTS!=="true")return;
  // Nigeria calendar month, only first local day. No historical catch-up.
  const date=new Date(Date.now()+3600000);
  if(date.getUTCDate()!==1)return;
  const end=Date.UTC(date.getUTCFullYear(),date.getUTCMonth(),1)-3600000;
  const start=Date.UTC(date.getUTCFullYear(),date.getUTCMonth()-1,1)-3600000;
  const period=new Date(start+3600000).toISOString().slice(0,7);
  queueInformationalNotice({key:"wallet:"+period,build:async s=>s.managers.map(m=>{
    const rows=s.ledger.filter(l=>l.managerId===m.id);
    // Undated legacy entries cannot be assigned safely to a statement period.
    if(!rows.length||rows.some(l=>!Number.isFinite(Date.parse(l.at))||!Number.isFinite(Number(l.amount))))return null;
    const opening=rows.filter(l=>Date.parse(l.at)<start).reduce((n,l)=>n+Number(l.amount),0);
    const month=rows.filter(l=>Date.parse(l.at)>=start&&Date.parse(l.at)<end);
    const credits=month.filter(l=>Number(l.amount)>0).reduce((n,l)=>n+Number(l.amount),0);
    const debits=month.filter(l=>Number(l.amount)<0).reduce((n,l)=>n-Number(l.amount),0);
    return {email:m.email,title:"YOUR WALLET STATEMENT",label:period,subject:"DLeague | Wallet statement "+period,lines:["Hello "+m.displayName+",","Your private ledger summary for "+period+".","Opening balance: "+notificationMoney(opening),"Closing balance: "+notificationMoney(opening+credits-debits),"This is a Clubhouse ledger summary, not a bank statement."],stats:[["CREDITS",notificationMoney(credits)],["DEBITS",notificationMoney(debits)]]};
  }).filter(Boolean)});
}

// Security & limits
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'", "https://cdn.tailwindcss.com", "https://js.paystack.co", "https://*.paystack.co", "https://*.paystack.com"],
      scriptSrcAttr: ["'self'", "'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://*.paystack.co"],
      imgSrc: ["'self'", "data:", "https:", "https://*.paystack.co", "https://*.paystack.com"],
      connectSrc: ["'self'", "https://fantasy.premierleague.com", "https://*.paystack.co", "https://*.paystack.com", "https://api.paystack.co", "https://js.paystack.co", "https://checkout.paystack.com"],
      frameSrc: ["'self'", "https://js.paystack.co", "https://*.paystack.co", "https://*.paystack.com", "https://checkout.paystack.com"],
      childSrc: ["'self'", "blob:"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"]
    }
  },
  crossOriginEmbedderPolicy: false
}));
app.use(cors({ origin: false }));
// Recovery must work even when all manager accounts and sessions have been lost.
// The private EXPORT_TOKEN is the sole credential for this specific endpoint.
const restoreTokenDigest = EXPORT_TOKEN ? crypto.createHash('sha256').update(EXPORT_TOKEN).digest() : null;
function validRestoreToken(req) {
  const supplied = req.headers['x-export-token'];
  return !!(restoreTokenDigest && typeof supplied === 'string' && supplied.length > 0 &&
    crypto.timingSafeEqual(restoreTokenDigest, crypto.createHash('sha256').update(supplied).digest()));
}
// Bound failed guesses without changing authentication for other admin routes.
const restoreFailures = new Map();
app.use('/api/admin/restore-from-export', (req, res, next) => {
  if (req.method !== 'POST') return next();
  res.set('Cache-Control', 'no-store');
  if (!validRestoreToken(req)) {
    const now = Date.now();
    for (const [key, entry] of restoreFailures) if (entry.until <= now) restoreFailures.delete(key);
    const key = req.ip || 'unknown';
    const entry = restoreFailures.get(key) || { count: 0, until: now + 60000 };
    if (entry.count >= 10) {
      res.set('Retry-After', String(Math.max(1, Math.ceil((entry.until - now) / 1000))));
      return res.status(429).json({ error: 'Too many invalid restore attempts. Try again in one minute.' });
    }
    if (restoreFailures.size < 1000 || restoreFailures.has(key)) {
      entry.count++;
      restoreFailures.set(key, entry);
    }
    return res.status(403).json({ error: 'A valid private EXPORT_TOKEN is required to restore a backup' });
  }
  console.info('[restore] Authorized upload received; parsing backup');
  return express.json({ limit: '12mb' })(req, res, err => {
    if (err) {
      console.warn('[restore] Backup upload rejected:', err.type || 'parse_error');
      return res.status(err.status === 413 ? 413 : 400).json({
        error: err.status === 413 ? 'Backup exceeds the 12 MB request limit' : 'Backup upload could not be read as complete JSON'
      });
    }
    console.info('[restore] Backup body parsed');
    next();
  });
});
app.use(express.json({ limit: REQUEST_BODY_LIMIT,verify:(req,res,buf)=>{if(req.originalUrl.startsWith("/api/paystack/webhook"))req.rawBody=Buffer.from(buf);} }));
app.use(express.urlencoded({ extended: false, limit: REQUEST_BODY_LIMIT }));
// Do not allow a leaked sync key to authorize commissioner actions. Export restore
// retains its dedicated EXPORT_TOKEN-based recovery auth and rate limiter.
app.use("/api/admin", (req, res, next) => {
  if (req.path === "/restore-from-export" || DEMO_MODE) return next();
  const commissioner = getAuthenticatedManager(req);
  if (!commissioner || String(commissioner.email || "").toLowerCase() !== ADMIN_EMAIL.toLowerCase()) {
    commissionerAudit(req,"commissioner_action_denied",{method:req.method,status:401});
    return res.status(401).json({ error: "Commissioner login required for administrative actions." });
  }
  if (req.method === "POST" && req.path === "/manual-credit" && MANUAL_CREDITS_PAUSED) {
    return res.status(423).json({ error: "Manual wallet credits are paused during financial recovery." });
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    const action=String(req.path||"").split("/").slice(0,4).join("/");
    res.on("finish",()=>commissionerAudit(req,"commissioner_action",{action,method:req.method,status:res.statusCode}));
  }
  next();
});
// Back-end enforcement: hiding a prediction button would not stop scheduled
// predictions or prevent the creation of new wallet-winning entries.
app.use((req, res, next) => {
  if (PREDICTIONS_DISABLED && req.method === "POST" &&
      (req.path.startsWith("/api/admin/prediction") || req.path.startsWith("/api/predictions/"))) {
    return res.status(423).json({ error: "Predictions have been suspended by the commissioner." });
  }
  next();
});

// Serve frontend
app.use(['/recovery.html', '/recovery.js'], (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
app.use(express.static(path.join(BASE_DIR, "public"), { maxAge: IS_PRODUCTION ? "1h" : 0, setHeaders: (res, file) => { if (["recovery.html", "recovery.js"].includes(path.basename(file))) res.setHeader("Cache-Control", "no-store"); } }));

// Ensure data dir
if (!fsSync.existsSync(DATA_DIR)) {
  fsSync.mkdirSync(DATA_DIR, { recursive: true });
}

// ============ DATA MODEL & STORE ============

const COMPETITIONS = {
  fpl: {
    key: "fpl",
    short: "FPL",
    name: "Premier League Fantasy",
    roundLabel: "GW",
    rounds: 38,
    seasonFee: 30000,
    contributionPerRound: 600,
    extraReserve: 1500,
    adminFee: 5000,
    reserveSplit: [
      { label: "League Winner", pct: 70 },
      { label: "Cup Winner", pct: 30 }
    ]
  },
  ucl: {
    key: "ucl",
    short: "UCL",
    name: "UCL Fantasy",
    roundLabel: "MD",
    rounds: 17,
    // Closed ₦15,000 — house never tops up.
    //   House                         ₦2,500
    //   MD contrib ₦600 × 17         ₦10,200  (90% = ₦9,180 to MD winners)
    //   2nd ₦600 + 3rd ₦400          ₦1,000  (the MD 10% reserve, NOT extra)
    //   Season winner (residual)     ₦2,320  (₦2,300 leftover + ₦20 crumbs)
    //   2,500+10,200+1,000+2,500 was ₦16,200 and would have required house to subsidise.
    seasonFee: 15000,
    contributionPerRound: 600,
    extraReserve: 0,
    adminFee: 2500,
    secondPlacePerManager: 600,
    thirdPlacePerManager: 400,
    reserveSplit: [
      { label: "League Phase", pct: 70 },
      { label: "Knockout Phase", pct: 30 }
    ]
  }
};

function createEmptyStore() {
  return {
    version: 1,
    settings: {
      currentRound: { fpl: 1, ucl: 1 },
      roundAverages: { fpl: 68, ucl: 52 },
      lastSyncAt: null,
      seasonName: "2026/27 D League",
      // Admin configured real league IDs for accurate standings, H2H, auto-settlements
      leagueIds: {
        fplClassic: "",  // e.g. "12345" for FPL league standings
        fplH2h: "",      // H2H league ID
        ucl: ""          // If UCL has equivalent identifier (or use internal)
      },
      leagueLocked: { fpl: false, ucl: false },  // Separate locks for FPL and UCL joins (admin controls independently)
      // Revenue tracking
      totalFplRevenue: 0,
      totalUclRevenue: 0,
      houseFplAdmin: 0,
      houseUclAdmin: 0,
      // Season pots: weekly contribs split, + direct 50/30/20 runner-up pots (20% house) from 10% house cuts on beef/sponsor payments (immediate)
      fplOverallPot: 0,
      fplCupPot: 0,
      uclOverallPot: 0,
      h2hOverallPot: 0,
      seasonReserveBoost: 0,
      firstRunnerUpPot: 0,
      secondRunnerUpPot: 0,
      // History for season review
      history: {
        weekly: [],      // {round, comp, winners: [{id, points}], pot, split, at}
        awards: [],      // sponsored and preset awards given
        beefs: [],       // personal beefs resolved
        standings: []    // snapshots per round {round, comp, top: [...] }
      }
    },
    managers: [],
    payments: [],
    scores: [],
    ledger: [],
    h2h: [],
    cup: {
      name: "D League Cup 26/27",
      stage: "Quarter Finals",
      prizeFund: 85000,
      bracket: []
    },
    challenges: [],
    sponsorships: [], // {id, sponsor, amount, target: 'gw_winner'|'best_captain'|'league_winner' etc, round? }
    events: [],
    complaints: [], // {id, managerId, email, title, description, relatedRound?, at, status: 'open'|'resolved'}
    beefs: [] // server-persisted personal beefs: {id, proposerId, opponentIds, category, stake, status, paidFromWallet, at, ...}
  };
}

let storeCache = null;
let storeWriteLock = false;
let db = null;
let lastHealthPing = null;
let healthPingCount = 0;

// Module-level best-backup finder. Only store-best + store-latest (never scan every timestamped dump — that stalled login).
let bestBackupCache = { at: 0, data: null };
function findBestBackupData() {
  try {
    if (bestBackupCache.data && (Date.now() - bestBackupCache.at) < 60 * 1000) return bestBackupCache.data;
    const backupsDir = path.join(DATA_DIR, "backups");
    if (!fsSync.existsSync(backupsDir)) return null;
    const candidates = [];
    for (const stable of ['store-best.json', 'store-latest.json']) {
      const p = path.join(backupsDir, stable);
      if (fsSync.existsSync(p)) {
        try {
          const data = JSON.parse(fsSync.readFileSync(p, "utf8"));
          const count = (data && Array.isArray(data.managers)) ? data.managers.length : 0;
          if (count > 0) candidates.push({ file: stable, count, data });
        } catch {}
      }
    }
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => b.count - a.count);
    const best = candidates[0];
    bestBackupCache = { at: Date.now(), data: best.data };
    return best.data;
  } catch (e) { /* ignore */ }
  return null;
}

// === TOP LEVEL DURABLE WRITE HELPERS (hoisted so persistStore, boot, mutations can use them) ===
// These are the key to watertight on free tier sleeps: atomic + fsync JSON sidecars written early and often.
function writeAtomicSidecar(data) {
  try {
    const statePath = path.join(DATA_DIR, 'current-state.json');
    const incomingN = (data && Array.isArray(data.managers)) ? data.managers.length : 0;
    if (incomingN === 0 && fsSync.existsSync(statePath)) {
      try {
        const prev = JSON.parse(fsSync.readFileSync(statePath, 'utf8'));
        if (prev && Array.isArray(prev.managers) && prev.managers.length > 0) {
          console.warn(`[sidecar] REFUSE empty sidecar write over ${prev.managers.length} managers`);
          return false;
        }
      } catch {}
    }
    const tmpPath = statePath + '.tmp';
    const json = JSON.stringify(data, null, 2);
    fsSync.writeFileSync(tmpPath, json);
    fsSync.renameSync(tmpPath, statePath);
    try {
      const fd = fsSync.openSync(statePath, 'r');
      fsSync.fsyncSync(fd);
      fsSync.closeSync(fd);
    } catch {}
    return true;
  } catch (e) {
    console.warn('[sidecar] writeAtomicSidecar failed:', e.message);
    return false;
  }
}

function writeAtomicCollection(name, data) {
  try {
    const p = path.join(DATA_DIR, `current-${name}.json`);
    if (Array.isArray(data)) {
      const existing = loadAtomicCollection(name);
      if (Array.isArray(existing) && existing.length > 0) {
        if (data.length === 0) {
          console.warn(`[atomic] REFUSE empty write for ${name} (keep ${existing.length})`);
          return;
        }
        if (data.length + 1 < existing.length) {
          if (name === 'managers' && storeCache && storeCache.settings) {
            const sets = deletedManagerSets(storeCache);
            const existingAlive = existing.filter(m => !isTombstonedManager(m, sets));
            if (data.length + 1 >= existingAlive.length) {
              // allow shrink of tombstoned (expunged) managers
            } else {
              console.warn(`[atomic] REFUSE shrink ${name} ${existing.length} -> ${data.length}`);
              return;
            }
          } else {
            console.warn(`[atomic] REFUSE shrink ${name} ${existing.length} -> ${data.length}`);
            return;
          }
        }
      }
    }
    const tmp = p + '.tmp';
    fsSync.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fsSync.renameSync(tmp, p);
    try {
      const fd = fsSync.openSync(p, 'r');
      fsSync.fsyncSync(fd);
      fsSync.closeSync(fd);
    } catch {}
  } catch (e) {
    console.warn(`[atomic] Failed to write ${name}:`, e.message);
  }
}

function readSidecarData() {
  try {
    const p = path.join(DATA_DIR, 'current-state.json');
    if (fsSync.existsSync(p)) {
      const data = JSON.parse(fsSync.readFileSync(p, 'utf8'));
      if (data && Array.isArray(data.managers)) return data;
    }
  } catch {}
  return null;
}

function deletedManagerSets(s) {
  const settings = (s && s.settings) || {};
  const ids = new Set(settings.deletedManagerIds || []);
  const emails = new Set((settings.deletedManagerEmails || []).map(e => String(e || '').toLowerCase()).filter(Boolean));
  return { ids, emails };
}

function isTombstonedManager(m, sets) {
  if (!m) return true;
  if (m.id && sets.ids.has(m.id)) return true;
  if (m.email && sets.emails.has(String(m.email).toLowerCase())) return true;
  return false;
}

function unionDeletedTombstones(intoSettings, fromSettings) {
  intoSettings = intoSettings || {};
  fromSettings = fromSettings || {};
  intoSettings.deletedManagerIds = Array.from(new Set([
    ...(intoSettings.deletedManagerIds || []),
    ...(fromSettings.deletedManagerIds || [])
  ].filter(Boolean)));
  intoSettings.deletedManagerEmails = Array.from(new Set([
    ...(intoSettings.deletedManagerEmails || []).map(e => String(e || '').toLowerCase()),
    ...(fromSettings.deletedManagerEmails || []).map(e => String(e || '').toLowerCase())
  ].filter(Boolean)));
  return intoSettings;
}

function applyDeletedManagerFilter(s) {
  if (!s) return s;
  const sets = deletedManagerSets(s);
  if (!sets.ids.size && !sets.emails.size) return s;
  if (Array.isArray(s.managers)) {
    s.managers = s.managers.filter(m => !isTombstonedManager(m, sets));
  }
  return s;
}

function preferRicherArray(name, current, incoming) {
  if (!Array.isArray(incoming)) return Array.isArray(current) ? current : incoming;
  if (!Array.isArray(current) || current.length === 0) return incoming;
  if (incoming.length === 0) {
    console.warn(`[store] skip empty ${name} override (keep ${current.length})`);
    return current;
  }
  if (incoming.length + 1 < current.length) {
    console.warn(`[store] skip shrink ${name} ${current.length} -> ${incoming.length}`);
    return current;
  }
  return incoming;
}

function scoreRowKey(sc) {
  return `${sc && sc.managerId}|${sc && sc.competition}|${sc && sc.round}`;
}

function mergeScoresPreferNumeric(primary, incoming) {
  const map = new Map();
  const consider = (sc) => {
    if (!sc || !sc.managerId || !sc.competition || sc.round == null) return;
    const k = scoreRowKey(sc);
    const prev = map.get(k);
    if (!prev) {
      map.set(k, sc);
      return;
    }
    const prevN = typeof prev.points === "number";
    const curN = typeof sc.points === "number";
    if (curN && !prevN) {
      map.set(k, sc);
      return;
    }
    if (!curN && prevN) return;
    if (sc.source === "manual-admin" && prev.source !== "manual-admin" && curN) {
      map.set(k, sc);
      return;
    }
    if (prev.source === "manual-admin" && sc.source !== "manual-admin") return;
    if ((sc.updatedAt || "") > (prev.updatedAt || "")) map.set(k, sc);
  };
  (primary || []).forEach(consider);
  (incoming || []).forEach(consider);
  return Array.from(map.values());
}

function unionFromBackup(primary, extra) {
  if (!extra) return primary;
  if (!primary) return extra;
  const result = primary;
  const mgrById = new Map((result.managers || []).map(m => [m.id, m]));
  (extra.managers || []).forEach(m => {
    if (m && m.id && !mgrById.has(m.id)) mgrById.set(m.id, m);
  });
  result.managers = Array.from(mgrById.values());
  ['payments', 'ledger', 'scores', 'beefs', 'sponsorships', 'challenges', 'potBoosts', 'events', 'complaints'].forEach(key => {
    const byId = new Map((result[key] || []).map(item => [item.id || JSON.stringify(item), item]));
    (extra[key] || []).forEach(item => {
      const iid = item.id || JSON.stringify(item);
      if (!byId.has(iid)) byId.set(iid, item);
    });
    result[key] = Array.from(byId.values());
  });
  if (extra.settings && result.settings) {
    ['totalFplRevenue', 'totalUclRevenue', 'houseFplAdmin', 'houseUclAdmin',
     'fplOverallPot', 'fplCupPot', 'uclOverallPot', 'uclSecondPlacePot', 'uclThirdPlacePot',
     'h2hOverallPot', 'firstRunnerUpPot', 'secondRunnerUpPot'].forEach(k => {
      const a = Number(result.settings[k] || 0);
      const b = Number(extra.settings[k] || 0);
      if (b > a) result.settings[k] = b;
    });
    if (Array.isArray(extra.settings.predictions) && extra.settings.predictions.length) {
      const have = new Set((result.settings.predictions || []).map(p => p && p.id));
      result.settings.predictions = result.settings.predictions || [];
      extra.settings.predictions.forEach(p => { if (p && p.id && !have.has(p.id)) result.settings.predictions.push(p); });
    }
  }
  return result;
}

function autoHealIfWiped(s) {
  if (!s) s = createEmptyStore();
  const curN = (s.managers || []).length;
  // Use in-memory best cache only (no disk scan). If backup has many more managers, merge them in.
  const cachedBest = bestBackupCache && bestBackupCache.data;
  const cachedN = (cachedBest && cachedBest.managers || []).length;
  if (cachedN > curN + 1) {
    console.warn(`[store] AUTO-HEAL from cached best: ${curN} -> merge ${cachedN}`);
    return applyDeletedManagerFilter(unionFromBackup(s, cachedBest));
  }
  if (curN >= 2) return applyDeletedManagerFilter(s);
  const side = readSidecarData();
  const best = findBestBackupData();
  const diskN = Math.max((side && side.managers || []).length, (best && best.managers || []).length);
  if (diskN > curN + 1 || (curN === 0 && diskN > 0)) {
    console.warn(`[store] AUTO-HEAL: in-memory managers=${curN}, disk best=${diskN} — merging sidecar/best backup (no empty persist)`);
    if (side) s = unionFromBackup(s, side);
    if (best) s = unionFromBackup(s, best);
  }
  return applyDeletedManagerFilter(s);
}

// Reconstruct any beef records referenced by beef_stake payments but missing from beefs list.
// This guarantees "beefs never disappear" as long as their stake payments were initiated.
function reconstructBeefsFromPayments(s) {
  if (!s) return 0;
  s.beefs = s.beefs || [];
  const beefMap = new Map(s.beefs.map(b => [b.id, b]));
  const stakePays = (s.payments || []).filter(p => p && p.type === 'beef_stake' && p.beefId);
  let added = 0;
  stakePays.forEach(p => {
    if (!beefMap.has(p.beefId)) {
      const stakeAmt = Number(p.amount) || 0;
      const recovered = {
        id: p.beefId,
        proposerId: p.managerId,
        opponentIds: [],
        participants: [p.managerId],
        category: 'Recovered beef (from payment record)',
        stake: stakeAmt,
        status: (s.ledger || []).some(l => l && l.type === 'beef_win' && l.beefId === p.beefId) ? 'settled' : 'accepted',
        paidBy: {},
        totalStaked: 0,
        prizePot: 0,
        at: p.confirmedAt || p.initiatedAt || nowISO(),
        reconstructed: true
      };
      s.beefs.push(recovered);
      beefMap.set(p.beefId, recovered);
      added++;
      console.log(`[beef] Reconstructed missing beef ${p.beefId} from stake payment for durability`);
    }
  });
  // Also fill/repair paidBy + prizePot from confirmed payments for all beefs
  s.beefs.forEach(b => {
    b.paidBy = b.paidBy || {};
    stakePays.filter(p => p.beefId === b.id && p.status === 'confirmed' && p.disposition !== 'wallet_refund').forEach(p => {
      if (!b.paidBy[p.managerId]) {
        const amt = p.amount || b.stake || 0;
        b.paidBy[p.managerId] = { amount: amt, ref: p.reference, paidAt: p.confirmedAt || p.at };
        b.totalStaked = (b.totalStaked || 0) + amt;
      }
    });
    const paidSoFar = Object.values(b.paidBy).reduce((sum, v) => sum + (Number(v.amount) || 0), 0);
    if (paidSoFar > 0) {
      b.prizePot = Math.floor(paidSoFar * 0.9);
    }
  });
  if (added > 0) {
    writeAtomicCollection('beefs', s.beefs || []);
  }
  return added;
}

// Derive and set first/secondRunnerUpPot from all confirmed beef_stake + sponsor payments.
// House cuts are 10% split 50/30/20 (20% to house). Call after bringing in payment/beef data via restore or repair.
function reconcileRunnerUpPots(s) {
  if (!s || !s.settings) return { first: 0, second: 0 };
  const payments = s.payments || [];
  let totalCuts = 0;

  // Sponsors (paystack path) - use payment records
  payments.filter(p => p.type === 'sponsor' && p.status === 'confirmed').forEach(p => {
    const amt = Number(p.amount) || 0;
    totalCuts += Math.floor(amt * 0.1);
  });

  // Beef cuts: derive from the beef records' paidBy (this is the authoritative "who paid how much for this beef").
  // Avoid using beef_stake payments here to prevent double-counting the same stakes.
  const beefs = s.beefs || [];
  beefs.forEach(b => {
    if (b.paidBy && typeof b.paidBy === 'object') {
      Object.values(b.paidBy).forEach(pay => {
        const amt = Number(pay && pay.amount) || 0;
        totalCuts += Math.floor(amt * 0.1);
      });
    }
  });

  // Wallet sponsors via sponsorships records (cuts applied directly in sponsor path)
  const sponsorships = s.sponsorships || [];
  sponsorships.forEach(sp => {
    const amt = Number(sp.amount) || 0;
    totalCuts += Math.floor(amt * 0.1);
  });

  const first = Math.floor(totalCuts * 0.5);
  const second = Math.floor(totalCuts * 0.3);
  const house = totalCuts - first - second;

  const prevFirst = s.settings.firstRunnerUpPot || 0;
  const prevSecond = s.settings.secondRunnerUpPot || 0;

  // Take the max so we don't lose value if some was already awarded or manually adjusted upward.
  // For a fresh restore of paid data, this will populate the correct value from the paid records.
  s.settings.firstRunnerUpPot = Math.max(prevFirst, first);
  s.settings.secondRunnerUpPot = Math.max(prevSecond, second);
  s.settings.houseFplAdmin = (s.settings.houseFplAdmin || 0) + house;

  if (first > prevFirst || second > prevSecond) {
    console.log(`[reconcile] Runner up pots updated from paid records: 1st ${prevFirst}→${s.settings.firstRunnerUpPot}, 2nd ${prevSecond}→${s.settings.secondRunnerUpPot}`);
    writeAtomicCollection('settings', s.settings);
  }

  return { first: s.settings.firstRunnerUpPot, second: s.settings.secondRunnerUpPot };
}

function loadAtomicCollection(name) {
  try {
    const p = path.join(DATA_DIR, `current-${name}.json`);
    if (fsSync.existsSync(p)) {
      return JSON.parse(fsSync.readFileSync(p, 'utf8'));
    }
  } catch (e) {}
  return null;
}

function initSQLite(retries = 2) {
  if (db) return db;
  const dbPath = path.join(DATA_DIR, "dleague.db");
  const walPath = dbPath + '-wal';
  const shmPath = dbPath + '-shm';

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      if (attempt > 0) {
        // On retry, try to clean potentially stale WAL/SHM from unclean previous shutdown (common on Render sleep/wake)
        try { if (fsSync.existsSync(walPath)) fsSync.unlinkSync(walPath); } catch {}
        try { if (fsSync.existsSync(shmPath)) fsSync.unlinkSync(shmPath); } catch {}
        console.log(`[store] Retrying SQLite init (attempt ${attempt}) after cleaning WAL/SHM`);
      }
      db = new Database(dbPath);
      db.pragma("journal_mode = WAL");
      db.pragma("synchronous = NORMAL");
      db.pragma("wal_autocheckpoint = 1000");
      try { db.pragma("wal_checkpoint(FULL)"); } catch (cpErr) { /* ignore checkpoint errors */ }
      db.exec(`
        CREATE TABLE IF NOT EXISTS store (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        )
      `);
      console.log(`[store] SQLite initialized at ${dbPath}`);
      return db;
    } catch (e) {
      console.warn(`[store] SQLite init attempt ${attempt} failed: ${e.message}`);
      db = null;
      if (attempt === retries) {
        throw e;
      }
    }
  }
}

async function loadStore() {
  if (storeCache) {
    storeCache = autoHealIfWiped(storeCache);
    // Even on cached/short-circuit return (common after restore sets storeCache directly),
    // always sanitize the admin record. This ensures that no matter what mangled data came from a user JSON restore,
    // the admin email entry always has canonical displayName "Bolade Oladejo", empty teams, correct code.
    try {
      const admins = (storeCache.managers || []).filter(m => m.email && m.email.toLowerCase() === ADMIN_EMAIL.toLowerCase());
      admins.forEach(a => {
        a.displayName = "Bolade Oladejo";
        a.accessCode = ADMIN_ACCESS_CODE;
        a.fpl = { teamId: "", teamName: "" };
        a.ucl = { teamId: "", teamName: "" };
        a.fplClubName = "";
        a.payoutDetails = a.payoutDetails || "";
        a.isAdmin = true;
      });
      if (admins.length > 1) {
        const keep = admins[0];
        storeCache.managers = (storeCache.managers || []).filter(m => m === keep || !(m.email && m.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()));
      }
    } catch (e) {}
    return storeCache;
  }

  const defaults = createEmptyStore();
  const dbPath = path.join(DATA_DIR, "dleague.db");

  const tryLoadFromDisk = () => {
    if (!db) initSQLite();
    const rows = db.prepare("SELECT key, value FROM store").all();
    const loaded = {};
    for (const row of rows) {
      loaded[row.key] = JSON.parse(row.value);
    }
    return loaded;
  };

  const tryLoadCurrentState = () => {
    try {
      const p = path.join(DATA_DIR, 'current-state.json');
      if (fsSync.existsSync(p)) {
        const data = JSON.parse(fsSync.readFileSync(p, 'utf8'));
        if (data && Array.isArray(data.managers)) {
          console.log(`[store] Loaded current-state.json sidecar with ${data.managers.length} managers`);
          return data;
        }
      }
    } catch (e) { /* ignore */ }
    return null;
  };

  // Use module-level (hoisted) for consistency; wrapper keeps old name in scope
  const findBestBackup = () => findBestBackupData();

  try {
    // Load per-collection atomic files first (these are written on every mutation and are the most up-to-date for user data).
    const atomicManagers = loadAtomicCollection('managers');
    const atomicPayments = loadAtomicCollection('payments');
    const atomicLedger = loadAtomicCollection('ledger');
    const atomicBeefs = loadAtomicCollection('beefs');
    const atomicSponsorships = loadAtomicCollection('sponsorships');
    const atomicChallenges = loadAtomicCollection('challenges');
    const atomicComplaints = loadAtomicCollection('complaints');
    const atomicScores = loadAtomicCollection('scores');
    const atomicSettings = loadAtomicCollection('settings');

    // Full sources for fallback
    const sidecarData = tryLoadCurrentState();
    let dbData = null;
    try {
      dbData = tryLoadFromDisk();
    } catch (e) {
      console.warn(`[store] DB load failed during collection: ${e.message}`);
    }
    const bestBackupData = findBestBackup();

    const sources = [
      { name: 'sidecar', data: sidecarData },
      { name: 'db', data: dbData },
      { name: 'bestBackup', data: bestBackupData }
    ].filter(s => s.data && Array.isArray(s.data.managers));

    // Pick the best source: highest manager count, tie-break by lastPersistedAt and ledger size
    let bestSource = null;
    let bestScore = -1;

    sources.forEach(src => {
      const mgrs = src.data.managers || [];
      const ledgerLen = (src.data.ledger || []).length;
      const payLen = (src.data.payments || []).length;
      const beefLen = (src.data.beefs || []).length;
      const persistedAt = (src.data.settings && src.data.settings.lastPersistedAt) || '';
      const score = mgrs.length * 10000 + ledgerLen * 10 + payLen * 5 + beefLen * 100 + (persistedAt ? 1 : 0);
      if (score > bestScore) {
        bestScore = score;
        bestSource = { ...src, mgrCount: mgrs.length, ledgerLen };
      }
    });

    let loaded;
    if (bestSource) {
      loaded = bestSource.data;
      console.log(`[store] Selected best source: ${bestSource.name} (${bestSource.mgrCount} managers, ${bestSource.ledgerLen} ledger entries)`);
    } else {
      // fallback to whatever we can
      loaded = dbData || sidecarData || bestBackupData || {};
    }

    // Override/merge with per-collection atomics — these are freshest because they are written on every beef/payment/sponsor etc.
    // NEVER let an empty/wiped atomic replace a richer loaded source (this is how "all data gone" happens on Render).
    if (atomicManagers && Array.isArray(atomicManagers)) loaded.managers = preferRicherArray('managers', loaded.managers, atomicManagers);
    if (atomicPayments && Array.isArray(atomicPayments)) loaded.payments = preferRicherArray('payments', loaded.payments, atomicPayments);
    if (atomicLedger && Array.isArray(atomicLedger)) loaded.ledger = preferRicherArray('ledger', loaded.ledger, atomicLedger);
    if (atomicBeefs && Array.isArray(atomicBeefs) && atomicBeefs.length > 0) loaded.beefs = preferRicherArray('beefs', loaded.beefs, atomicBeefs);
    if (atomicSponsorships && Array.isArray(atomicSponsorships)) loaded.sponsorships = preferRicherArray('sponsorships', loaded.sponsorships, atomicSponsorships);
    if (atomicChallenges && Array.isArray(atomicChallenges)) loaded.challenges = preferRicherArray('challenges', loaded.challenges, atomicChallenges);
    if (atomicComplaints && Array.isArray(atomicComplaints)) loaded.complaints = preferRicherArray('complaints', loaded.complaints, atomicComplaints);
    if (atomicScores && Array.isArray(atomicScores)) loaded.scores = mergeScoresPreferNumeric(loaded.scores, atomicScores);
    if (atomicSettings && typeof atomicSettings === 'object') loaded.settings = { ...(loaded.settings || {}), ...atomicSettings };

    // Apply delete filter early on overrides too (deletedManagerIds may be in settings)
    const earlyDel = new Set((loaded.settings && loaded.settings.deletedManagerIds) || []);
    if (earlyDel.size && Array.isArray(loaded.managers)) {
      loaded.managers = loaded.managers.filter(m => !earlyDel.has(m && m.id));
    }

    storeCache = loaded || {};

    let needsPersist = false;

    // Ensure critical non-data keys (settings) without forcing empty data arrays over potentially missing keys
    if (!storeCache.settings) {
      storeCache.settings = { ...defaults.settings };
      needsPersist = true;
    }
    storeCache.settings.firstRunnerUpPot = storeCache.settings.firstRunnerUpPot || 0;
    storeCache.settings.secondRunnerUpPot = storeCache.settings.secondRunnerUpPot || 0;
    storeCache.settings.uclSecondPlacePot = storeCache.settings.uclSecondPlacePot || 0;
    storeCache.settings.uclThirdPlacePot = storeCache.settings.uclThirdPlacePot || 0;
    if (!Array.isArray(storeCache.settings.deletedManagerIds)) storeCache.settings.deletedManagerIds = [];
    if (!Array.isArray(storeCache.settings.deletedManagerEmails)) storeCache.settings.deletedManagerEmails = [];
    updateSeasonPots(storeCache);  // ensure UCL overall pot is correct based on revenue
    // Initialize collection keys to arrays only if completely absent (first run); do not overwrite or persist empty if key missing after partial load
    ['managers','payments','scores','ledger','h2h','challenges','sponsorships','events','complaints','beefs','potBoosts'].forEach(k => {
      if (!Array.isArray(storeCache[k])) storeCache[k] = [];
    });
    if (!storeCache.cup) storeCache.cup = { ...defaults.cup };

    function mergeSources(primary, ...others) {
      const result = { ...primary };
      // Start from primary (usually the freshest SQLite or sidecar)
      ['managers', 'payments', 'ledger', 'scores', 'events', 'sponsorships', 'challenges', 'h2h', 'complaints', 'beefs', 'potBoosts'].forEach(key => {
        if (!Array.isArray(result[key])) result[key] = [];
      });
      if (!result.settings) result.settings = { ...defaults.settings };

      const allSources = [primary, ...others].filter(Boolean);

      // Managers: union by id (recover any that existed in any source)
      const mgrById = new Map(result.managers.map(m => [m.id, m]));
      allSources.forEach(src => {
        (src.managers || []).forEach(m => {
          if (m && m.id && !mgrById.has(m.id)) {
            mgrById.set(m.id, m);
            console.log(`[store] Merged missing manager from other source: ${m.email || m.displayName}`);
          }
        });
      });
      result.managers = Array.from(mgrById.values());

      applyDeletedManagerFilter(result);

      // Ledger, payments, scores, complaints etc: union by id (preserve *all* historical + recent winnings/settlements)
      ['ledger', 'payments', 'scores', 'events', 'sponsorships', 'challenges', 'complaints', 'beefs', 'potBoosts'].forEach(key => {
        const byId = new Map((result[key] || []).map(item => [item.id || JSON.stringify(item), item]));
        allSources.forEach(src => {
          (src[key] || []).forEach(item => {
            const iid = item.id || JSON.stringify(item);
            if (!byId.has(iid)) {
              byId.set(iid, item);
            }
          });
        });
        result[key] = Array.from(byId.values());
      });

      // For revenue/pot numbers, take the maximum seen (never lose money tracking)
      const moneyKeys = ['totalFplRevenue', 'totalUclRevenue', 'houseFplAdmin', 'houseUclAdmin',
                         'fplOverallPot', 'fplCupPot', 'uclOverallPot', 'uclSecondPlacePot', 'uclThirdPlacePot', 'h2hOverallPot', 'seasonReserveBoost',
                         'firstRunnerUpPot', 'secondRunnerUpPot'];
      moneyKeys.forEach(k => {
        let maxVal = (result.settings[k] || 0);
        allSources.forEach(src => {
          const v = (src.settings && src.settings[k]) || 0;
          if (v > maxVal) maxVal = v;
        });
        result.settings[k] = maxVal;
      });

      // Prefer the most recent lastPersistedAt
      let newestAt = result.settings.lastPersistedAt || '';
      allSources.forEach(src => {
        const at = (src.settings && src.settings.lastPersistedAt) || '';
        if (at > newestAt) newestAt = at;
      });
      if (newestAt) result.settings.lastPersistedAt = newestAt;

      return result;
    }

    // Apply merge on top of the best source (union managers + all ledger entries etc.)
    const beforeCount = (storeCache.managers || []).length;
    const sidecar = sidecarData;
    const bestBackup = bestBackupData;
    storeCache = mergeSources(storeCache, sidecar, bestBackup);
    applyDeletedManagerFilter(storeCache);
    storeCache.scores = mergeScoresPreferNumeric(storeCache.scores, []);
    const afterCount = (storeCache.managers || []).length;

    // Reconstruct any beefs that have payment records but lost their beef doc. Critical for "beefs never disappear".
    try { reconstructBeefsFromPayments(storeCache); } catch (e) { console.warn('[beef] reconstruct failed', e.message); }
    try { reconcileRunnerUpPots(storeCache); } catch (e) { console.warn('[runnerup] reconcile failed', e.message); }

    if (afterCount > beforeCount) {
      console.log(`[store] Reconciled extra managers: ${beforeCount} -> ${afterCount}. All ledger entries preserved.`);
    }

    // Persist only when we actually healed/merged — a full persist on every boot rewrites JSON backups and stalls the first page load.

    // Last resort: empty OR wiped (e.g. only admin left) vs a richer backup — auto-heal, don't wait for the restore button.
    if (bestBackup && (bestBackup.managers || []).length > (storeCache.managers || []).length + 1) {
      storeCache = unionFromBackup(storeCache, bestBackup);
      console.log(`[store] AUTO-HEAL from best backup: managers now ${(storeCache.managers || []).length}`);
      needsPersist = true;
    } else if (beforeCount === 0 && afterCount === 0 && bestBackup && (bestBackup.managers || []).length > 0) {
      storeCache = bestBackup;
      console.log(`[store] Last-resort full restore from best backup (no data in DB or sidecar).`);
      needsPersist = true;
    }

    console.log(`[store] Loaded from SQLite: ${storeCache.managers ? storeCache.managers.length : 0} managers`);

    // Dedup GW/MD win history by (comp,round) to preserve winners roll integrity (keep earliest entry if dups from prior repeated settles).
    // This + inside-guard push in settle prevents "two different winners for same GW" even across restarts/re-calls.
    if (storeCache.settings) {
      storeCache.settings.history = storeCache.settings.history || { weekly: [], awards: [], beefs: [], standings: [] };
      if (Array.isArray(storeCache.settings.history.weekly)) {
        const seen = new Set();
        storeCache.settings.history.weekly = storeCache.settings.history.weekly.filter(h => {
          const key = `${h.comp || h.competition || ''}:${h.round}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
      }
    }

    // Normalize ONLY for old season data...
    if (storeCache.settings && (storeCache.settings.seasonName.includes("2025/26") || storeCache.settings.seasonName.includes("25/26"))) {
      storeCache.settings.seasonName = "2026/27 D League";
      storeCache.settings.currentRound = { fpl: 1, ucl: 1 };
      storeCache.settings.leagueLocked = { fpl: false, ucl: false };
      storeCache.settings.history = { weekly: [], awards: [], beefs: [], standings: [] };
      storeCache.settings.firstRunnerUpPot = 0;
      storeCache.settings.secondRunnerUpPot = 0;
      storeCache.scores = [];
      needsPersist = true;
      console.log("[store] Normalized to 2026/27 season start (round=1, unlocked). Existing managers/payments/ledger fully protected.");
    }

    if (needsPersist) await persistStore();

    // Migrate old boolean...
    if (typeof storeCache.settings.leagueLocked === 'boolean') {
      const wasLocked = storeCache.settings.leagueLocked;
      storeCache.settings.leagueLocked = { fpl: wasLocked, ucl: wasLocked };
      needsPersist = true;
    }

    // One-time migration from old store.json - make much stricter to avoid overwriting good data
    const oldStorePath = STORE_FILE;
    const hasManagers = Array.isArray(storeCache.managers) && storeCache.managers.length > 0;
    if (!hasManagers && fsSync.existsSync(oldStorePath)) {
      try {
        const raw = fsSync.readFileSync(oldStorePath, "utf8");
        const oldData = JSON.parse(raw);
        if (oldData && Array.isArray(oldData.managers) && oldData.managers.length > 0) {
          storeCache = { ...defaults, ...oldData };
          await persistStore();
          console.log("[store] Migrated managers from old store.json to SQLite");
        }
        try { fsSync.renameSync(oldStorePath, oldStorePath + ".migrated"); } catch {}
      } catch (migErr) {
        console.warn("[store] Old store.json migration skipped/failed:", migErr.message);
      }
    }

    // Heal any paid managers lost during migration or prior bad updates
    await recoverOrphanedPaidManagers();

    // Auto-recover richer state if current looks low (free tier safety)
    const atomicMgrs = loadAtomicCollection('managers');
    if (atomicMgrs && atomicMgrs.length > (storeCache.managers || []).length) {
      console.log(`[store] Auto-recovery: atomics have ${atomicMgrs.length} managers vs ${ (storeCache.managers || []).length } - promoting`);
      storeCache.managers = atomicMgrs;
      const p = loadAtomicCollection('payments');
      if (p) storeCache.payments = p;
      const l = loadAtomicCollection('ledger');
      if (l) storeCache.ledger = l;
      const b = loadAtomicCollection('beefs');
      if (b) storeCache.beefs = b;
      const pb = loadAtomicCollection('potBoosts');
      if (pb) storeCache.potBoosts = pb;
    }

    // Reconstruct beefs from payments after recovery too
    try { reconstructBeefsFromPayments(storeCache); } catch (e) { console.warn('[beef] reconstruct after recovery failed', e.message); }
    try { reconcileRunnerUpPots(storeCache); } catch (e) { console.warn('[runnerup] reconcile failed', e.message); }

    // After any load, immediately promote the current state to per-collection atomics.
    // This ensures that even if we loaded from an older full sidecar, the latest merged view is durable.
    writeAtomicCollection('managers', storeCache.managers);
    writeAtomicCollection('payments', storeCache.payments);
    writeAtomicCollection('ledger', storeCache.ledger);
    writeAtomicCollection('beefs', storeCache.beefs || []);
    writeAtomicCollection('sponsorships', storeCache.sponsorships || []);
    writeAtomicCollection('challenges', storeCache.challenges || []);
    writeAtomicCollection('potBoosts', storeCache.potBoosts || []);
    writeAtomicCollection('complaints', storeCache.complaints || []);
    writeAtomicCollection('scores', storeCache.scores || []);
    if (storeCache.settings) writeAtomicCollection('settings', storeCache.settings);
    // force promote beefs atomic to ensure never lost
    writeAtomicCollection('beefs', storeCache.beefs || []);

    // Ensure runner up pots are consistent with payments (solid for restores)
    try { reconcileRunnerUpPots(storeCache); } catch (e) {}

    // Always heal the admin record by email after any load/merge. Prevents "admin shows as Obed" or team attached after restores or bad merges.
    try {
      const admins = (storeCache.managers || []).filter(m => m.email && m.email.toLowerCase() === ADMIN_EMAIL.toLowerCase());
      admins.forEach(a => {
        a.displayName = "Bolade Oladejo";
        a.accessCode = ADMIN_ACCESS_CODE;
        a.fpl = { teamId: "", teamName: "" };
        a.ucl = { teamId: "", teamName: "" };
        a.fplClubName = "";
        a.payoutDetails = a.payoutDetails || "";
        a.isAdmin = true;
      });
      if (admins.length === 0) {
        // create if completely missing
        storeCache.managers = storeCache.managers || [];
        storeCache.managers.push({
          id: generateId("mgr"),
          displayName: "Bolade Oladejo",
          email: ADMIN_EMAIL,
          accessCode: ADMIN_ACCESS_CODE,
          fpl: { teamId: "", teamName: "" },
          ucl: { teamId: "", teamName: "" },
          payoutDetails: "",
          fplClubName: "",
          createdAt: nowISO(),
          isAdmin: true
        });
      }
      if (admins.length > 1) {
        // keep only one, prefer the one that was already there or first
        console.warn("[load] Multiple admin email records found after merge — deduping");
        // keep the first, remove others (rare)
        const keep = admins[0];
        storeCache.managers = (storeCache.managers || []).filter(m => m === keep || !(m.email && m.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()));
        storeCache.managers.push(keep); // ensure
      }
    } catch (e) { console.warn("admin heal in loadStore failed", e.message); }

    // Force the healed admin record to disk atomics immediately (so even bad exports/restores don't stick mangled data forever)
    try {
      writeAtomicCollection('managers', storeCache.managers || []);
      // schedule a full persist without blocking return
      setTimeout(() => { persistStore().catch(() => {}); }, 5);
    } catch (e) {}

    return storeCache;
  } catch (e) {
    console.warn(`[store] SQLite load failed after recovery attempts: ${e.message}. Trying sidecar + best-backup...`);
    const sidecar = tryLoadCurrentState();
    const best = findBestBackup();
    if (sidecar && (sidecar.managers || []).length > 0) {
      storeCache = sidecar;
      console.log(`[store] Rescued from current-state.json sidecar in catch: ${(sidecar.managers || []).length} managers.`);
      setTimeout(() => { persistStore().catch(()=>{}); }, 50);
      return storeCache;
    }
    if (best && (best.managers || []).length > 0) {
      storeCache = best;
      console.log(`[store] Rescued from best backup in final catch: ${(best.managers || []).length} managers. Will persist.`);
      setTimeout(() => { persistStore().catch(()=>{}); }, 50);
      return storeCache;
    }
    // Last resort: empty in-memory only (disk + backups are untouched)
    storeCache = createEmptyStore();
    return storeCache;
  }
}

async function persistStore() {
  if (storeWriteLock) return;
  storeWriteLock = true;
  try {
    if (!db) initSQLite();

    storeCache = autoHealIfWiped(storeCache || createEmptyStore());
    applyDeletedManagerFilter(storeCache);

    // Safety guard: never clobber good data with empty managers on a persist.
    // Expunged managers are tombstoned — do not restore them from a longer atomic snapshot.
    const currentMgrCount = (storeCache.managers || []).length;
    const bestMgrs = loadAtomicCollection('managers') || [];
    const tomb = deletedManagerSets(storeCache);
    const filteredBestMgrs = (bestMgrs || []).filter(m => !isTombstonedManager(m, tomb));
    if (filteredBestMgrs.length > currentMgrCount) {
      console.warn(`[persist] Guard: current has ${currentMgrCount} managers, best atomic alive has ${filteredBestMgrs.length} — restoring best (expunged excluded)`);
      storeCache.managers = preferRicherArray('managers', storeCache.managers, filteredBestMgrs);
      const bestPays = loadAtomicCollection('payments');
      if (bestPays) storeCache.payments = preferRicherArray('payments', storeCache.payments, bestPays);
      const bestLed = loadAtomicCollection('ledger');
      if (bestLed) storeCache.ledger = preferRicherArray('ledger', storeCache.ledger, bestLed);
      const bestBeefs = loadAtomicCollection('beefs');
      if (bestBeefs) storeCache.beefs = preferRicherArray('beefs', storeCache.beefs, bestBeefs);
      const bestSpon = loadAtomicCollection('sponsorships');
      if (bestSpon) storeCache.sponsorships = preferRicherArray('sponsorships', storeCache.sponsorships, bestSpon);
      const bestChallenges = loadAtomicCollection('challenges');
      if (bestChallenges) storeCache.challenges = preferRicherArray('challenges', storeCache.challenges, bestChallenges);
      const bestPotBoosts = loadAtomicCollection('potBoosts');
      if (bestPotBoosts) storeCache.potBoosts = preferRicherArray('potBoosts', storeCache.potBoosts, bestPotBoosts);
      const bestScores = loadAtomicCollection('scores');
      if (bestScores) storeCache.scores = mergeScoresPreferNumeric(storeCache.scores, bestScores);
      const bestSet = loadAtomicCollection('settings');
      if (bestSet) {
        const keptTomb = {
          deletedManagerIds: (storeCache.settings && storeCache.settings.deletedManagerIds) || [],
          deletedManagerEmails: (storeCache.settings && storeCache.settings.deletedManagerEmails) || []
        };
        storeCache.settings = { ...(storeCache.settings || {}), ...bestSet };
        unionDeletedTombstones(storeCache.settings, keptTomb);
      }
    }
    applyDeletedManagerFilter(storeCache);

    if ((storeCache.managers || []).length === 0) {
      console.error('[persist] ABORT persist of 0 managers — refusing to wipe disk');
      return;
    }

    const insert = db.prepare("INSERT OR REPLACE INTO store (key, value) VALUES (?, ?)");
    const tx = db.transaction((store) => {
      for (const [key, value] of Object.entries(store)) {
        insert.run(key, JSON.stringify(value));
      }
    });

    // Write durable sidecar FIRST (atomic) before touching DB.
    writeAtomicSidecar(storeCache);
    // Also write per-collection atomics on every persist (belt and suspenders)
    writeAtomicCollection('managers', storeCache.managers);
    writeAtomicCollection('payments', storeCache.payments);
    writeAtomicCollection('ledger', storeCache.ledger);
    writeAtomicCollection('beefs', storeCache.beefs || []);
    writeAtomicCollection('sponsorships', storeCache.sponsorships || []);
    writeAtomicCollection('challenges', storeCache.challenges || []);
    writeAtomicCollection('potBoosts', storeCache.potBoosts || []);
    writeAtomicCollection('scores', storeCache.scores || []);
    writeAtomicCollection('settings', storeCache.settings || {});

    tx(storeCache);
    console.log(`[store] Persisted to SQLite: ${storeCache.managers ? storeCache.managers.length : 0} managers`);
    // Force a full checkpoint after every successful write — helps a lot with Render wake reliability
    try { if (db) db.pragma("wal_checkpoint(FULL)"); } catch {}

    // CRITICAL: Always set lastPersistedAt so we can prefer freshest data across sources
    if (!storeCache.settings) storeCache.settings = {};
    storeCache.settings.lastPersistedAt = nowISO();

    // Extra safety: timestamped + stable latest + "best" (highest managers ever). Prune carefully to never lose high-count history.
    try {
      const backupsDir = path.join(DATA_DIR, "backups");
      if (!fsSync.existsSync(backupsDir)) fsSync.mkdirSync(backupsDir, { recursive: true });
      const currentCount = (storeCache.managers || []).length;

      // 1. Timestamped snapshot at most every 5 minutes (full JSON + prune was stalling every persist)
      const nowMs = Date.now();
      const doHeavyBackup = (nowMs - lastTimestampedBackupAt) > 5 * 60 * 1000;
      if (doHeavyBackup) {
        lastTimestampedBackupAt = nowMs;
        const tsPath = path.join(backupsDir, `store-${new Date().toISOString().replace(/[:.]/g,'-')}.json`);
        fsSync.writeFileSync(tsPath, JSON.stringify(storeCache, null, 2));
      }

      // 2. store-latest.json — never replace a richer latest with an empty/wiped snapshot
      const latestPath = path.join(backupsDir, 'store-latest.json');
      let latestCount = 0;
      try {
        const prevL = JSON.parse(fsSync.readFileSync(latestPath, 'utf8'));
        latestCount = (prevL.managers || []).length;
      } catch {}
      if (currentCount > 0 && currentCount + 1 >= latestCount) {
        fsSync.writeFileSync(latestPath, JSON.stringify(storeCache, null, 2));
      } else {
        console.warn(`[backup] skip store-latest.json write (would ${currentCount} over ${latestCount})`);
      }

      // 3. Only promote to store-best.json when we see a new high (or equal on first)
      const bestPath = path.join(backupsDir, 'store-best.json');
      let bestCount = 0;
      try {
        const prev = JSON.parse(fsSync.readFileSync(bestPath, 'utf8'));
        bestCount = (prev.managers || []).length;
      } catch {}
      if (currentCount >= bestCount && currentCount > 0) {
        fsSync.writeFileSync(bestPath, JSON.stringify(storeCache, null, 2));
        bestBackupCache = { at: Date.now(), data: storeCache };
        if (currentCount > bestCount) console.log(`[backup] New best snapshot: ${currentCount} managers -> store-best.json`);
      }

      // 4. (Sidecar already written at start of persist for max durability before DB tx)
      // 5. Smart prune only when we took a timestamped snapshot (parsing every backup on every persist is slow)
      if (!doHeavyBackup) {
        // skip prune this persist
      } else {
      const all = fsSync.readdirSync(backupsDir)
        .filter(f => f.startsWith('store-') && f.endsWith('.json'))
        .map(f => {
          let c = 0;
          try {
            const d = JSON.parse(fsSync.readFileSync(path.join(backupsDir, f), 'utf8'));
            c = (d.managers || []).length;
          } catch {}
          return { f, c };
        });
      const keepCount = Math.max(bestCount, currentCount);
      // Keep newest first, plus all that have >= keepCount
      const sortedNewest = [...all].sort((a,b) => b.f.localeCompare(a.f)); // rough newest by name ts
      const toDelete = [];
      let kept = 0;
      for (const item of sortedNewest) {
        const isStable = item.f.includes('best') || item.f.includes('latest');
        const isHigh = item.c >= keepCount && item.c > 0;
        if (isStable || isHigh || kept < 12) {
          kept++;
        } else {
          toDelete.push(item.f);
        }
      }
      toDelete.forEach(f => { try { fsSync.unlinkSync(path.join(backupsDir, f)); } catch {} });
      }
    } catch (bErr) { console.warn("[backup] failed", bErr.message); }
  } catch (e) {
    console.error("[store] Persist failed:", e.message);
  } finally {
    storeWriteLock = false;
  }
}

function getStore() {
  if (!storeCache) {
    try {
      if (!db) initSQLite();
      const rows = db.prepare("SELECT key, value FROM store").all();
      storeCache = {};
      for (const row of rows) {
        storeCache[row.key] = JSON.parse(row.value);
      }
      console.log(`[store] getStore loaded: ${storeCache.managers ? storeCache.managers.length : 0} managers`);
      // If getStore direct read sees low, do not auto override here (loadStore owns the best-backup logic). Rely on callers using loadStore.
    } catch (e) {
      console.warn(`[store] getStore load failed: ${e.message}. Returning fresh empty without caching (rely on loadStore).`);
      // Return a throw-away empty so we don't cache a wipe state. Real data should come from loadStore().
      return createEmptyStore();
    }
  }

  // Heal admin on any getStore access too (defensive for direct calls after restores)
  try {
    const admins = (storeCache.managers || []).filter(m => m.email && m.email.toLowerCase() === ADMIN_EMAIL.toLowerCase());
    admins.forEach(a => {
      a.displayName = "Bolade Oladejo";
      a.accessCode = ADMIN_ACCESS_CODE;
      a.fpl = { teamId: "", teamName: "" };
      a.ucl = { teamId: "", teamName: "" };
      a.fplClubName = "";
      a.payoutDetails = a.payoutDetails || "";
      a.isAdmin = true;
    });
  } catch (e) {}

  return storeCache;
}

// ============ HELPERS ============

function generateId(prefix = "id") {
  return prefix + "_" + crypto.randomBytes(6).toString("hex");
}

function nowISO() {
  return new Date().toISOString();
}

function signToken(payload) {
  const mgr=getManagerById(payload.managerId);
  const admin=String(mgr?.email||"").toLowerCase()===ADMIN_EMAIL.toLowerCase();
  const key=admin&&!DEMO_MODE?ADMIN_SESSION_KEY:SYNC_TOKEN;
  if (!key) throw new Error("Session signing key unavailable");
  const data=JSON.stringify(payload);
  const sig=crypto.createHmac("sha256",key).update(data).digest("hex");
  return Buffer.from(data).toString("base64")+"."+sig;
}

function verifyToken(token) {
  try {
    if (!token || typeof token !== "string" || token.length>2048) return null;
    const parts=token.split(".");
    if(parts.length!==2 || !/^[a-f0-9]{64}$/.test(parts[1]))return null;
    const [b64,sig]=parts;
    const data=Buffer.from(b64,"base64").toString();
    const decoded=JSON.parse(data);
    const mgr=getManagerById(decoded?.managerId);
    if(!mgr)return null;
    const admin=String(mgr.email||"").toLowerCase()===ADMIN_EMAIL.toLowerCase();
    const key=admin&&!DEMO_MODE?ADMIN_SESSION_KEY:SYNC_TOKEN;
    if(!key)return null;
    const expected=crypto.createHmac("sha256",key).update(data).digest("hex");
    if(!equalText(expected,sig))return null;
    const maxAge=admin&&!DEMO_MODE?30*60*1000:24*60*60*1000;
    if(!Number.isFinite(decoded.iat)||decoded.iat>Date.now()+60000||Date.now()-decoded.iat>maxAge)return null;
    return decoded;
  } catch {return null;}
}

function getAuthenticatedManager(req) {
  const token = req.headers.authorization?.replace("Bearer ", "");
  const decoded = verifyToken(token);
  if (!decoded || !decoded.managerId) return null;
  return getManagerById(decoded.managerId);
}

function isAdminRequest(req) {
  if (DEMO_MODE) return true;
  const mgr=getAuthenticatedManager(req);
  return String(mgr?.email||"").toLowerCase()===ADMIN_EMAIL.toLowerCase();
}

function getPredictionsList(s) {
  if (!s.settings) s.settings = {};
  if (!Array.isArray(s.settings.predictions)) s.settings.predictions = [];
  return s.settings.predictions;
}

function livePrediction(s) {
  const list=getPredictionsList(s);
  return list.find(p=>p?.status==="open")||list.filter(p=>p?.status==="locked").sort((a,b)=>(b.round||0)-(a.round||0))[0]||null;
}

function parsePredictionOptions(raw) {
  const arr = Array.isArray(raw) ? raw : String(raw || '').split(/\r?\n/);
  const seen = new Set();
  const out = [];
  arr.forEach(x => {
    const t = String(x || '').trim();
    if (!t || seen.has(t.toLowerCase())) return;
    seen.add(t.toLowerCase());
    out.push(t);
  });
  return out.slice(0, 24);
}

// Blind pool: hide vote text until locked/settled. Viewer still sees their own text while open.
function predictionForViewer(pred, viewerId) {
  if (!pred) return null;
  const effectiveStatus=pred.status==="open"&&pred.round&&entryDeadlinePassed(pred.round,pred.deadlineAt)?"locked":pred.status;
  const reveal=effectiveStatus==="locked"||effectiveStatus==="settled"||effectiveStatus==="superseded";
  return {
    ...pred,status:effectiveStatus,
    votes: (pred.votes || []).map(v => {
      const own = viewerId && v.managerId === viewerId;
      if (reveal || own) return { ...v };
      return { managerId: v.managerId, displayName: v.displayName, at: v.at, submitted: true };
    })
  };
}

function requireSyncAuth(req, res, next) {
  if (DEMO_MODE) return next();
  const token = req.headers["x-sync-token"] || req.query.token;
  if (SYNC_TOKEN && token !== SYNC_TOKEN) {
    return res.status(403).json({ error: "Invalid sync token" });
  }
  next();
}

function requireExportAuth(req, res, next) {
  if (DEMO_MODE) return next();
  const token = req.headers["x-export-token"] || req.query.token;
  // Never disclose personal/financial backup data if a deployment omitted its export secret.
  if (!EXPORT_TOKEN || token !== EXPORT_TOKEN) {
    return res.status(403).json({ error: "Valid EXPORT_TOKEN required" });
  }
  next();
}

async function logEvent(type, payload) {
  const s = await loadStore();
  s.events.unshift({ id: generateId("evt"), type, payload, at: nowISO() });
  if (s.events.length > 200) s.events.length = 200;
  await persistStore();
}

async function notifyAdminOfJoinRequest(join) {
  console.log("\n========================================");
  console.log("📨 NEW SELF-SERVE JOIN");
  console.log("Manager auto-created with code (self-serve flow):");
  console.log("  Name:   ", join.name);
  console.log("  Email:  ", join.email);
  console.log("  FPL Club:", join.fplClubName);
  console.log("  FPL ID: ", join.fplId || 'not provided');
  console.log("  CODE:   ", join.accessCode || 'N/A');
  console.log("  Time:   ", new Date().toISOString());
  console.log("Check admin cockpit for the new manager (no manual code gen needed unless fixing).");
  console.log("========================================\n");

  const subject = "D League Clubhouse - New Self-Serve Access";
  const text = `Hi ${join.name},\n\nYou (or the system) generated your access code for FPL club "${join.fplClubName}".\n\nYour code: ${join.accessCode || 'see dashboard'}\n\nLogin at the Clubhouse with your email + this code.\n\nThank you,\nD League Clubhouse`;

  // Send to the requester (confirmation) + BCC to admin
  if (mailer) {
    try {
      await mailer.sendMail({
        from: process.env.FROM_EMAIL || ADMIN_EMAIL,
        to: join.email,
        bcc: ADMIN_EMAIL,
        subject,
        text: simulationNoticeText([text])
      });
      console.log("[email] Join notification sent to", join.email);
    } catch (e) {
      console.error("[email] Failed to send:", e.message);
    }
  }
}

// ============ MANAGER & PAYMENT LOGIC ============

function getManagerById(id) {
  const s = getStore();
  return s.managers.find(m => m.id === id);
}

function getPaidStatus(manager, comp) {
  const s = getStore();
  const payments = s.payments.filter(p => p.managerId === manager.id && p.competition === comp && p.status === "confirmed");
  return payments.length > 0;
}

function isFullyPaidFor(manager, comp) {
  return getPaidStatus(manager, comp);
}

function getEligibleManagers(comp) {
  const s = getStore();
  return s.managers.filter(m => {
    const p = s.payments.find(pp => pp.managerId === m.id && pp.competition === comp && pp.status === "confirmed");
    return !!p;
  });
}

async function awardEvent(s){
  if(!fplEvents.length)fplEvents=(await safeFetchJSON(FPL_BASE+"/bootstrap-static/"))?.events||[];
  return fplEvents.find(e=>e.id===Number(s.settings.currentRound?.fpl)&&!e.finished&&!((s.ledger||[]).some(l=>l.type==="weekly_win"&&l.competition==="fpl"&&Number(l.round)===e.id)))||nextOpenEvent();
}
function sponsorTargetValid(target){return target==="prediction-week"||Object.prototype.hasOwnProperty.call(BEEF_LOGIC_MAP,String(target||"").replace(/^preset:/,""));}
async function bindSponsor(s,target){
  if(target==="prediction-week"){
    const p=livePrediction(s);
    if(!p||p.status!=="open"||(p.round&&entryDeadlinePassed(p.round,p.deadlineAt)))return null;
    return {round:p.round||null,predictionId:p.id};
  }
  const e=await awardEvent(s);
  return e?{round:e.id}:null;
}
async function confirmPayment(managerId, competition, reference, amount, paystackData = null) {
  const s = await loadStore();
  const mgr = getManagerById(managerId);
  const existing = s.payments.find(p => p.reference === reference);
  if(existing?.status==="confirmed")return existing;
  if(existing?.type==="beef_stake"){
    if (existing.status !== "confirmed") {
      existing.status = "confirmed";
      existing.confirmedAt = nowISO();
      existing.paystackData = paystackData;
    }
    if (existing.type === 'beef_stake' && existing.beefId) {
      let beef = (s.beefs || []).find(b => b.id === existing.beefId);
      const payerId = existing.managerId;
      const paidAmt = existing.amount || (beef && beef.stake) || 0;
      if (!beef && existing.beefId) {
        // Create stub so paid beef never disappears and cut is always accounted
        beef = {
          id: existing.beefId,
          proposerId: payerId,
          opponentIds: [],
          participants: [payerId],
          category: 'Beef (recovered on payment)',
          stake: paidAmt,
          status: 'accepted',
          paidBy: {},
          totalStaked: 0,
          prizePot: 0,
          at: nowISO(),
          reconstructedOnPay: true
        };
        s.beefs = s.beefs || [];
        s.beefs.push(beef);
      }
      if(beef&&(beef.locked||entryDeadlinePassed(beef.joinDeadline,beef.deadlineAt)||!["proposed","accepted"].includes(beef.status)||beef.paidBy?.[payerId])){
        // Verified late/duplicate stake is returned to the payer wallet, not an already locked contest.
        s.ledger.push({id:generateId("ldg"),type:"beef_stake_refund",managerId:payerId,amount:Number(paidAmt),reference,note:"Late or duplicate confirmed beef stake returned to wallet",at:nowISO()});
        existing.disposition="wallet_refund";beef=null;
      }
      if (beef) {
        beef.stakePaid = true;
        beef.stakePaymentRef = reference;
        beef.paidBy = beef.paidBy || {};
        if (!beef.paidBy[payerId]) {
          beef.paidBy[payerId] = { amount: paidAmt, ref: reference, paidAt: nowISO() };
          beef.totalStaked = (beef.totalStaked || 0) + paidAmt;
          const cut = Math.floor(paidAmt * 0.1);
          const first = Math.floor(cut * 0.5);
          const second = Math.floor(cut * 0.3);
          const house = cut - first - second;
          s.settings.firstRunnerUpPot = (s.settings.firstRunnerUpPot || 0) + first;
          s.settings.secondRunnerUpPot = (s.settings.secondRunnerUpPot || 0) + second;
          s.settings.houseFplAdmin = (s.settings.houseFplAdmin || 0) + house;
          s.ledger.push({
            id: generateId("ldg"),
            type: "runner_up_fund",
            managerId: "system",
            amount: -cut,
            note: `House cut 50/30/20 (20% house) from beef stake payment for "${beef.category}"`,
            at: nowISO()
          });
          beef.prizePot = (beef.prizePot || 0) + (paidAmt - cut);
        }
      }
    }
    writeAtomicCollection('beefs', s.beefs || []);
    writeAtomicCollection('settings', s.settings || {});
    await persistStore();
    return existing;
  }

  const payment = existing||{id:generateId("pay"),managerId,competition,reference};
  Object.assign(payment,{amount:Number(amount),status:"confirmed",confirmedAt:nowISO(),paystackData});
  if(!existing)s.payments.push(payment);

  if (payment.type === 'beef_stake' && payment.beefId) {
    let beef = (s.beefs || []).find(b => b.id === payment.beefId);
    const payerId = payment.managerId;
    const paidAmt = payment.amount || (beef && beef.stake) || 0;
    if (!beef && payment.beefId) {
      beef = {
        id: payment.beefId,
        proposerId: payerId,
        opponentIds: [],
        participants: [payerId],
        category: 'Beef (recovered on payment)',
        stake: paidAmt,
        status: 'accepted',
        paidBy: {},
        totalStaked: 0,
        prizePot: 0,
        at: nowISO(),
        reconstructedOnPay: true
      };
      s.beefs = s.beefs || [];
      s.beefs.push(beef);
    }
    if (beef) {
      beef.stakePaid = true;
      beef.stakePaymentRef = reference || payment.reference;
      beef.paidBy = beef.paidBy || {};
      beef.paidBy[payerId] = {
        amount: paidAmt,
        ref: reference || payment.reference,
        paidAt: nowISO()
      };
      beef.totalStaked = (beef.totalStaked || 0) + paidAmt;
      const cut = Math.floor(paidAmt * 0.1);
      const first = Math.floor(cut * 0.5);
      const second = Math.floor(cut * 0.3);
      const house = cut - first - second;
      s.settings.firstRunnerUpPot = (s.settings.firstRunnerUpPot || 0) + first;
      s.settings.secondRunnerUpPot = (s.settings.secondRunnerUpPot || 0) + second;
      s.settings.houseFplAdmin = (s.settings.houseFplAdmin || 0) + house;
      s.ledger.push({
        id: generateId("ldg"),
        type: "runner_up_fund",
        managerId: "system",
        amount: -cut,
        note: `House cut 60/40 to 1st/2nd runner up from beef stake payment for "${beef.category}"`,
        at: nowISO()
      });
      beef.prizePot = (beef.prizePot || 0) + (paidAmt - cut);
    }
  }

  if (payment.type === 'sponsor' && payment.sponsorTarget) {
    s.sponsorships = s.sponsorships || [];
    const sponsorRow={id:generateId("sp"),sponsor:payment.sponsorName||mgr.displayName,sponsorManagerId:mgr.id,amount:payment.amount,target:payment.sponsorTarget,round:payment.targetRound||null,predictionId:payment.predictionId||null,paymentReference:reference,status:"active",at:nowISO()};
    s.sponsorships.push(sponsorRow);
    // Immediate house cut 60/40 to runner ups on sponsor payment
    const sponsorAmt = Number(payment.amount) || 0;
    const sponsorCut = Math.floor(sponsorAmt * 0.1);
    sponsorRow.netAmount=sponsorAmt-sponsorCut;
    if (sponsorCut > 0) {
      const sf = Math.floor(sponsorCut * 0.5);
      const ss = Math.floor(sponsorCut * 0.3);
      const sh = sponsorCut - sf - ss;
      s.settings.firstRunnerUpPot = (s.settings.firstRunnerUpPot || 0) + sf;
      s.settings.secondRunnerUpPot = (s.settings.secondRunnerUpPot || 0) + ss;
      s.settings.houseFplAdmin = (s.settings.houseFplAdmin || 0) + sh;
      s.ledger.push({
        id: generateId("ldg"),
        type: "runner_up_fund",
        managerId: "system",
        amount: -sponsorCut,
        note: `10% house cut 50/30/20 (20% house) from sponsor "${payment.sponsorTarget}" on payment`,
        at: nowISO()
      });
    }
    if(payment.sponsorTarget==="prediction-week"){
      const pred=getPredictionsList(s).find(p=>p.id===payment.predictionId&&p.status!=="settled");
      if(pred){pred.prize=Number(pred.prize||0)+sponsorRow.netAmount;sponsorRow.status="allocated";}
      else sponsorRow.status="needs_review";
    }else if(!payment.targetRound)sponsorRow.status="needs_review";
  }

  if (payment.type === 'pot_boost' && payment.potTarget) {
    const target = payment.potTarget;
    const amt = Number(payment.amount) || 0;
    if (amt > 0 && mgr) {
      // 100% of voluntary boost goes to the chosen pot (no house cut on manager boosts)
      if (target === 'h2h') {
        s.settings.h2hOverallPot = (s.settings.h2hOverallPot || 0) + amt;
      } else if (target === 'overall') {
        s.settings.fplOverallPot = (s.settings.fplOverallPot || 0) + amt;
      } else if (target === 'cup') {
        s.settings.fplCupPot = (s.settings.fplCupPot || 0) + amt;
      } else if (target === 'first-ru' || target === 'reserve') {
        s.settings.firstRunnerUpPot = (s.settings.firstRunnerUpPot || 0) + amt;
      } else if (target === 'second-ru') {
        s.settings.secondRunnerUpPot = (s.settings.secondRunnerUpPot || 0) + amt;
      } else if (target === 'weekly') {
        // Track for current round; will be added to this week's payout + projections
        const cur=Number(payment.targetRound);
        if(Number.isInteger(cur)&&cur>=1&&cur<=38){
          s.settings.weeklyBoosts=s.settings.weeklyBoosts||{};
          s.settings.weeklyBoosts[cur]=Number(s.settings.weeklyBoosts[cur]||0)+amt;
          const winners=(s.ledger||[]).filter(l=>l.type==="weekly_win"&&l.competition==="fpl"&&Number(l.round)===cur);
          if(winners.length){
            const share=Math.floor(amt/winners.length);
            winners.forEach((w,i)=>s.ledger.push({id:generateId("ldg"),type:"weekly_boost_win",managerId:w.managerId,competition:"fpl",round:cur,amount:share+(i===0?amt-share*winners.length:0),reference,note:"Late confirmed GW"+cur+" boost to existing winner",at:nowISO()}));
          }
        }else payment.disposition="needs_review";
      }

      s.potBoosts = s.potBoosts || [];
      s.potBoosts.push({
        id: generateId("bost"),
        managerId: mgr.id,
        target,
        amount: amt,
        round: target==="weekly"?payment.targetRound||null:null,
        reference,
        at: nowISO()
      });

      s.ledger.push({
        id: generateId("ldg"),
        type: "pot_boost",
        managerId: mgr.id,
        amount: 0,  // history only; does not credit personal wallet (boost is contribution to collective pot)
        boostAmount: amt,
        note: `${mgr.displayName}${mgr.fplClubName ? ' of ' + mgr.fplClubName : ''} added ₦${amt} to ${target} pot`,
        at: nowISO()
      });

      writeAtomicCollection('potBoosts', s.potBoosts);
      writeAtomicCollection('ledger', s.ledger);
    }
  }

  if (payment.type !== 'sponsor' && payment.type !== 'pot_boost' && payment.type !== 'beef_stake') {
    // Track revenue
    const compDef = COMPETITIONS[competition];
    const houseFee = compDef ? (compDef.adminFee || 0) : 0;
    if (competition === 'fpl' || competition === 'ucl') {
      const revKey = `total${competition.charAt(0).toUpperCase() + competition.slice(1)}Revenue`;
      const houseKey = `house${competition.charAt(0).toUpperCase() + competition.slice(1)}Admin`;
      s.settings[revKey] = (s.settings[revKey] || 0) + Math.max(0, Number(amount) - houseFee);
      s.settings[houseKey] = (s.settings[houseKey] || 0) + Math.min(Number(amount), houseFee);
    }

    if (competition === 'fpl') {
      s.settings.h2hOverallPot = (s.settings.h2hOverallPot || 0) + 1500;
      s.settings.fplOverallPot = (s.settings.fplOverallPot || 0) + 525;
      s.settings.fplCupPot = (s.settings.fplCupPot || 0) + 175;
    }
    if (competition === 'ucl') {
      // Pre-allocate 2nd/3rd pots immediately on manager pay (like fpl fixed pots + ucl 20% overall).
      // This ensures 2nd/3rd reflect as soon as paid, BEFORE any MD/pot settlement.
      // 600/400 split chosen to approx full-season 10%-reserve share per paid manager (no settlement required to see).
      // Additional pays (or edit service fees) will add to house and/or these.
      s.settings.uclSecondPlacePot = (s.settings.uclSecondPlacePot || 0) + 600;
      s.settings.uclThirdPlacePot = (s.settings.uclThirdPlacePot || 0) + 400;
    }
  }

  await logEvent("payment_confirmed", { managerId, competition, reference, amount });
  updateSeasonPots(s);
  writeAtomicSidecar(s);
  writeAtomicCollection('payments', s.payments);
  writeAtomicCollection('ledger', s.ledger);
  writeAtomicCollection('managers', s.managers);
  writeAtomicCollection('beefs', s.beefs || []);
  writeAtomicCollection('settings', s.settings || {});
  await persistStore();

  if(payment.type==="sponsor"){
    const row=(s.sponsorships||[]).find(sp=>sp.paymentReference===reference);
    if(row&&row.status!=="needs_review")queueCommunityNotice("sponsor:"+reference,"Sponsored award: "+row.target,[row.sponsor+" sponsored "+row.target+".","Contribution: "+notificationMoney(row.amount)+" | Prize addition: "+notificationMoney(row.netAmount),row.round?"FPL GW"+row.round:"Prediction of the Week"],"#prediction-week");
  }
  if(payment.type==="pot_boost"&&payment.disposition!=="needs_review")queueCommunityNotice("boost:"+reference,"Prize pot boosted",[mgr.displayName+" added "+notificationMoney(payment.amount)+" to the "+payment.potTarget+" pot.",payment.targetRound?"FPL GW"+payment.targetRound:"Season pot"]);


  return payment;
}

function countPaidManagersInStore(s, competition) {
  const paidIds = new Set(
    (s.payments || [])
      .filter(p => p && p.competition === competition && p.status === 'confirmed' && p.managerId)
      .map(p => p.managerId)
  );
  return (s.managers || []).filter(m => m && paidIds.has(m.id)).length;
}

// Closed UCL books: prizes over the season + house = n × ₦15,000. 2nd/3rd are the MD 10%, not extra.
function deriveUclClosedPots(n, extraPrizeRevenue) {
  n = Math.max(0, Math.floor(Number(n) || 0));
  extraPrizeRevenue = Math.max(0, Math.floor(Number(extraPrizeRevenue) || 0));
  const ucl = COMPETITIONS.ucl;
  const rounds = ucl.rounds || 17;
  const mdContrib = ucl.contributionPerRound || 600;
  const feePer = ucl.seasonFee || 15000;
  const housePer = ucl.adminFee || 2500;
  const prize = n * Math.max(0, feePer - housePer) + extraPrizeRevenue;
  const mdWeek = Math.floor(n * mdContrib * 0.9);
  const mdSeason = mdWeek * rounds;
  const second = n * (ucl.secondPlacePerManager || 600);
  const third = n * (ucl.thirdPlacePerManager || 400);
  const first = Math.max(0, prize - mdSeason - second - third);
  return {
    n,
    house: n * housePer,
    prize,
    mdWeek,
    mdSeason,
    first,
    second,
    third
  };
}

function updateSeasonPots(s) {
  if (!s || !s.settings) return;
  // fplOverallPot / fplCupPot are populated EXCLUSIVELY via settleWeeklyPot's 10% weekly reserve (75%/25%).
  // Stop deriving once end-of-season awards have been written (pots stay at settled/zero).
  const uclSeasonAwarded = (s.ledger || []).some(l => l.type === 'ucl_season_win');
  if (uclSeasonAwarded) return;

  const n = countPaidManagersInStore(s, 'ucl');
  const ucl = COMPETITIONS.ucl;
  const derivedPrize = n * Math.max(0, (ucl.seasonFee || 0) - (ucl.adminFee || 0));
  // Only real surplus above n × ₦12,500 prize revenue can raise the season winner. Never invent house money.
  const extra = Math.max(0, (s.settings.totalUclRevenue || 0) - derivedPrize);
  const pots = deriveUclClosedPots(n, extra);
  s.settings.uclOverallPot = pots.first;
  s.settings.uclSecondPlacePot = pots.second;
  s.settings.uclThirdPlacePot = pots.third;
}

function calculateRoundPot(compKey, round, paidCount) {
  const c = COMPETITIONS[compKey];
  const contrib = paidCount * c.contributionPerRound;
  return {
    total: contrib,
    winnerShare: Math.floor(contrib * 0.9),
    reserve: contrib - Math.floor(contrib * 0.9)
  };
}

// ============ AUTO SETTLEMENT & PAYOUTS (for live) ============

const settlingRounds = new Map();
let fplEvents = [];
function officialFplFinal(event){return event?.finished===true&&event.data_checked!==false;}
function finalRoundScores(s, comp, round) {
  if(!["fpl","ucl"].includes(comp)||!Number.isInteger(round)||round<1||round>(comp==="fpl"?38:17))return null;
  const paid=new Set((s.payments||[]).filter(p=>p.competition===comp&&p.status==="confirmed").map(p=>p.managerId));
  const eligible=(s.managers||[]).filter(m=>paid.has(m.id));
  if(!eligible.length)return null;
  const rows=new Map();
  for(const sc of s.scores||[]){
    if(sc.competition!==comp||Number(sc.round)!==round||sc.isFinal!==true||sc.simulated||!Number.isFinite(sc.points)||sc.source!==(comp==="fpl"?"official-fpl":"manual-admin")||!paid.has(sc.managerId))continue;
    if(rows.has(sc.managerId))return null;
    rows.set(sc.managerId,sc);
  }
  return eligible.every(m=>rows.has(m.id))?eligible.map(m=>rows.get(m.id)):null;
}
async function settleWeeklyPot(comp, round, noticeOptions = {}) {
  round=Number(round);
  const key=comp+":"+round;
  if(settlingRounds.has(key)) return settlingRounds.get(key);
  const task=(async()=>{
    if(comp==="fpl"){
      const events=noticeOptions.events || (await safeFetchJSON(FPL_BASE+"/bootstrap-static/"))?.events;
      if(!events?.some(e=>Number(e.id)===round && officialFplFinal(e))) return 0;
    } else if(comp!=="ucl") return 0;
    const s=await loadStore();
    const rows=finalRoundScores(s,comp,round);
    if(!rows) { console.log("[SETTLE] deferred incomplete final scores "+key); return 0; }
    if((s.ledger||[]).some(l=>l.type==="weekly_win"&&l.competition===comp&&Number(l.round)===round))return 0;
    return settleWeeklyPotFinal(comp,round,noticeOptions);
  })().finally(()=>settlingRounds.delete(key));
  settlingRounds.set(key,task);
  return task;
}
async function settleWeeklyPotFinal(comp, round, noticeOptions = {}) {
  const s = await loadStore();
  const eligible = getEligibleManagers(comp);
  const paidCount = eligible.filter(m => isFullyPaidFor(m, comp)).length;
  // Notification-only snapshot: UCL settlement itself can promote scores to final.
  // Do not announce unless all eligible UCL entries were final before settlement.
  const noticeUclFinal = comp!=="ucl" || eligible.every(m=>(s.scores||[]).some(sc=>sc.managerId===m.id && sc.competition==="ucl" && Number(sc.round)===Number(round) && sc.isFinal===true && !sc.simulated && sc.source==="manual-admin" && typeof sc.points==="number"));
  if (paidCount === 0) return 0;

  const pot = calculateRoundPot(comp, round, paidCount);

  // Only the exact round's complete, verified final scores may authorize money movement.
  const complete = finalRoundScores(s,comp,round);
  if(!complete)return 0;
  const scores=complete.map(sc=>({...sc}));

  scores.sort((a, b) => b.points - a.points);

  // Ensure the store reflects the points for this round (isFinal). Use appropriate source.
  scores.forEach(sc => {
    const source = (comp === 'fpl') ? 'official-fpl' : 'manual-admin';
    // Only update points/source/isFinal; preserve existing picks/extra data needed for beef compute etc.
    upsertScore(s, sc.managerId, comp, round, sc.points, source, true, null);
  });

  // Credit winner(s) - split pot equally if tie
  const maxPoints = Math.max(...scores.map(sc => sc.points));
  const tiedWinners = scores.filter(sc => sc.points === maxPoints);

  // Guard against duplicate win credits (prevents double wallet credits and fake win counts)
  const alreadyWin = (s.ledger || []).some(l => l.competition === comp && l.round === round && l.type === 'weekly_win');
  if (!alreadyWin) {
    const curWeeklyBoost = comp==="fpl" ? Number(s.settings.weeklyBoosts?.[round] || 0) : 0;
    const totalForWinners = pot.winnerShare + curWeeklyBoost;
    const sharePerWinner = Math.floor(totalForWinners / tiedWinners.length);
    tiedWinners.forEach((w,i) => {
      s.ledger.push({
        id: generateId("ldg"),
        type: "weekly_win",
        managerId: w.managerId,
        competition: comp,
        round,
        amount: sharePerWinner + (i===0 ? totalForWinners-sharePerWinner*tiedWinners.length : 0),
        note: `${comp.toUpperCase()} GW/MD ${round} winner (90%${curWeeklyBoost ? ' + boosts' : ''} split for tie)`,
        at: nowISO()
      });
    });
  }

  // Guard fpl season pot contributions too (was outside, could double on re-calls)
  if (comp === 'fpl') {
    const alreadyContrib = (s.ledger || []).some(l => l.competition === comp && l.round === round && l.type === 'season_pot_contribution');
    if (!alreadyContrib) {
      const weeklyReserve = pot.reserve;
      const toOverall = Math.floor(weeklyReserve * 0.75);
      const toCup = weeklyReserve - toOverall;
      s.settings.fplOverallPot = (s.settings.fplOverallPot || 0) + toOverall;
      s.settings.fplCupPot = (s.settings.fplCupPot || 0) + toCup;

      // Log transparently but these go to season pots
      s.ledger.push({
        id: generateId("ldg"),
        type: "season_pot_contribution",
        managerId: "system",
        competition: comp,
        round,
        amount: -weeklyReserve,
        note: `Weekly reserve split 75% overall / 25% cup from ${comp} ${round}`,
        at: nowISO()
      });
    }
  } else {
    // UCL: 10% reserve from MD pot *was* source for 2nd/3rd. Now funded pre on pay (see confirm/mark-paid)
    // so pots reflect as soon as managers pay (no MD settle required). Keep guard+ledger for audit.
    const alreadyReserve = (s.ledger || []).some(l => l.competition === comp && l.round === round && l.type === 'ucl_runner_up_contribution');
    if (!alreadyReserve) {
      const res = pot.reserve;
      // Note: pot increments for 2nd/3rd removed here; pre-allocated on payment (600/400 per UCL paid mgr)
      // to satisfy "reflect on manager pay before any settlement".
      s.ledger.push({
        id: generateId("ldg"),
        type: "ucl_runner_up_contribution",
        managerId: "system",
        competition: comp,
        round,
        amount: -res,
        note: `Reserve from UCL MD ${round} to 2nd/3rd place pots (pre-funded on pay)`,
        at: nowISO()
      });
    }
  }

  // History must be written BEFORE persist — previously it was appended after persistStore,
  // so MD/GW winners rolls could stay empty even after a successful settle.
  if (!alreadyWin) {
    s.settings.history = s.settings.history || {weekly: [], awards: [], beefs: [], standings: []};
    if (!Array.isArray(s.settings.history.weekly)) s.settings.history.weekly = [];
    const histKey = `${comp}:${round}`;
    const alreadyHist = s.settings.history.weekly.some(h => `${h.comp || h.competition || ''}:${h.round}` === histKey);
    if (!alreadyHist) {
      s.settings.history.weekly.push({
        round,
        comp,
        winners: tiedWinners.map(w => ({id: w.managerId, points: w.points})),
        pot: pot.winnerShare + (comp==="fpl"?Number(s.settings.weeklyBoosts?.[round]||0):0),
        split: tiedWinners.length > 1,
        at: nowISO()
      });
    }
  }
  backfillWeeklyHistoryFromLedger(s);
  if (comp === "ucl") alignUclCurrentToSettled(s);

  writeAtomicSidecar(s);
  writeAtomicCollection('settings', s.settings || {});
  writeAtomicCollection('ledger', s.ledger || []);
  await persistStore();
  await logEvent("pot_settled", { comp, round, winners: tiedWinners.map(w => w.managerId), amount: pot.winnerShare });
  if (!alreadyWin) await queueAdminBackup("settled-"+comp+"-"+round);
  if (comp==="ucl" && !alreadyWin && noticeUclFinal && Number.isInteger(Number(round)) && Number(round)>0) queueCompetitionNotice({kind:"round", key:comp+":"+round, comp, round:Number(round), entryIds:(s.ledger||[]).filter(l=>l.type==="weekly_win" && l.competition===comp && Number(l.round)===Number(round)).map(l=>l.id)});

  return pot.winnerShare;
}

function backfillWeeklyHistoryFromLedger(s) {
  if (!s) return 0;
  s.settings = s.settings || {};
  s.settings.history = s.settings.history || { weekly: [], awards: [], beefs: [], standings: [] };
  if (!Array.isArray(s.settings.history.weekly)) s.settings.history.weekly = [];
  const have = new Set(
    s.settings.history.weekly.map(h => `${h.comp || h.competition || ''}:${h.round}`)
  );
  const wins = (s.ledger || []).filter(l => l && l.type === 'weekly_win' && l.managerId && l.round != null);
  const byKey = new Map();
  wins.forEach(l => {
    const key = `${l.competition || ''}:${l.round}`;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(l);
  });
  let added = 0;
  byKey.forEach((entries, key) => {
    if (have.has(key)) return;
    const sep = key.indexOf(':');
    const comp = key.slice(0, sep);
    const round = Number(key.slice(sep + 1));
    if (!comp || !Number.isFinite(round)) return;
    const winners = entries.map(l => {
      const sc = (s.scores || []).find(row => row.managerId === l.managerId && row.competition === comp && Number(row.round) === round);
      return { id: l.managerId, points: sc && typeof sc.points === 'number' ? sc.points : null };
    });
    s.settings.history.weekly.push({
      round,
      comp,
      winners,
      pot: entries.reduce((sum, l) => sum + (Number(l.amount) || 0), 0),
      split: entries.length > 1,
      at: entries[0].at || nowISO(),
      backfilled: true
    });
    added += 1;
  });
  return added;
}

// Latest UCL matchday that already has a winner. Display follows this unless an admin
// has moved the clubhouse onto a later matchday.
function highestSettledUclMd(s) {
  let max = 0;
  const weekly = (s && s.settings && s.settings.history && s.settings.history.weekly) || [];
  weekly.forEach(h => {
    const comp = h && (h.comp || h.competition) || "";
    if (comp !== "ucl") return;
    const r = Number(h.round);
    if (Number.isFinite(r) && r > max) max = r;
  });
  (s && s.ledger || []).forEach(l => {
    if (!l || l.type !== "weekly_win" || l.competition !== "ucl") return;
    const r = Number(l.round);
    if (Number.isFinite(r) && r > max) max = r;
  });
  if (max > 17) max = 17;
  return max;
}

// Move the shown UCL matchday forward to the latest settled one. Never rewinds a later choice.
function alignUclCurrentToSettled(s) {
  if (!s) return false;
  s.settings = s.settings || {};
  s.settings.currentRound = s.settings.currentRound || { fpl: 1, ucl: 1 };
  const settled = highestSettledUclMd(s);
  const cur = Number(s.settings.currentRound.ucl) || 1;
  const next = Math.min(17, Math.max(cur, settled || 0));
  if (next === cur) return false;
  s.settings.currentRound.ucl = next;
  return true;
}

async function settleUclEndOfSeason() {
  const s = await loadStore();
  const notificationBefore = notificationLedgerIds(s);
  const uclPaid = getEligibleManagers('ucl');
  if (uclPaid.length < 3) return [];

  // Compute totals from stored per-MD scores (admin entered or synced)
  const withTotals = uclPaid.map(mgr => {
    const total = s.scores
      .filter(sc => sc.managerId === mgr.id && sc.competition === 'ucl' && typeof sc.points === 'number')
      .reduce((sum, sc) => sum + (sc.points || 0), 0);
    return { id: mgr.id, displayName: mgr.displayName, total };
  }).sort((a, b) => b.total - a.total);

  const first = withTotals[0];
  const second = withTotals[1];
  const third = withTotals[2];

  const awarded = [];

  const overall = s.settings.uclOverallPot || 0;
  if (overall > 0 && first) {
    s.ledger.push({
      id: generateId("ldg"),
      type: "ucl_season_win",
      managerId: first.id,
      competition: "ucl",
      round: 17,
      amount: overall,
      note: "UCL Season Winner",
      at: nowISO()
    });
    s.settings.uclOverallPot = 0;
    awarded.push({ type: 'overall', managerId: first.id, amount: overall });
  }

  const secPot = s.settings.uclSecondPlacePot || 0;
  if (secPot > 0 && second) {
    s.ledger.push({
      id: generateId("ldg"),
      type: "ucl_season_win",
      managerId: second.id,
      competition: "ucl",
      round: 17,
      amount: secPot,
      note: "UCL 2nd Place",
      at: nowISO()
    });
    s.settings.uclSecondPlacePot = 0;
    awarded.push({ type: 'second', managerId: second.id, amount: secPot });
  }

  const thiPot = s.settings.uclThirdPlacePot || 0;
  if (thiPot > 0 && third) {
    s.ledger.push({
      id: generateId("ldg"),
      type: "ucl_season_win",
      managerId: third.id,
      competition: "ucl",
      round: 17,
      amount: thiPot,
      note: "UCL 3rd Place",
      at: nowISO()
    });
    s.settings.uclThirdPlacePot = 0;
    awarded.push({ type: 'third', managerId: third.id, amount: thiPot });
  }

  if (awarded.length) {
    await persistStore();
    await logEvent("ucl_season_settled", { awarded });
    queueNewLedgerNotice(s, notificationBefore,{kind:"season",key:"ucl",comp:"ucl",label:"UCL SEASON AWARDS",audience:getEligibleManagers("ucl").map(m=>m.id)},["ucl_season_win"]);
  }
  return awarded;
}

function computeWinnerFromLogic(logic, s) {
  // Server side simple version of compute
  const scores = s.scores || [];
  // Simplified: top by recent or total
  const mgrScores = s.managers.map(m => {
    const recent = scores.find(sc => sc.managerId === m.id && sc.competition === 'fpl' && sc.isFinal) || {};
    return { m, points: recent.points || 0 };
  });
  mgrScores.sort((a,b) => b.points - a.points);
  return mgrScores[0] ? mgrScores[0].m : s.managers[0];
}

// Server-side preset logic for auto-resolving beefs and awards using detailed FPL picks data (per round, per teamId).
// Beefs use the joinDeadline round's final data. This uses the same picks stored during syncFPL (extra.picks with multiplier, type, points).
const BEEF_LOGIC_MAP = {
  'cap-clutch': 'highestCaptain',
  'bench-bandit': 'highestBench',
  'clean-king': 'defencePoints',
  'mid-maestro': 'midfieldPoints',
  'fwd-fury': 'forwardPoints',
  'chip-wizard': 'chipPerformance',
  'top-scorer': 'highestTotal'
};

function getManagerRoundData(managerId, round, s) {
  const sc = (s.scores || []).find(sc => sc.managerId === managerId && sc.competition === 'fpl' && Number(sc.round) === Number(round) && sc.isFinal);
  if (!sc) return { total: 0, picks: [], chip: null };
  // Support both flat (from sync) and nested extra
  const picks = (sc.picks || (sc.extra && sc.extra.picks)) || [];
  const chip = (sc.activeChip || (sc.extra && sc.extra.activeChip)) || null;
  return {
    total: typeof sc.points === 'number' ? sc.points : 0,
    picks,
    chip
  };
}

function computeBeefWinner(beef, round, s) {
  const logicKey = beef.category || '';
  const logic = BEEF_LOGIC_MAP[logicKey] || logicKey;
  const parts = [...new Set([beef.proposerId, ...(beef.opponentIds || []), ...(beef.participants || [])].filter(Boolean))].filter(id=>Number(beef.paidBy?.[id]?.amount)>=Number(beef.stake));
  if (parts.length<2) return null;

  let bests = [];
  let bestScore = -Infinity;

  for (const pid of parts) {
    const data = getManagerRoundData(pid, round, s);
    const picks = data.picks;
    let score = 0;

    if (logic === 'highestCaptain') {
      const cap = picks.find(p => p.multiplier > 1);
      score = cap ? (cap.points || 0) : 0;
    } else if (logic === 'highestBench') {
      // Bench points independent of bench boost chip: look at bench players (position > 11)
      score = picks.filter(p => (p.position || 0) > 11).reduce((sum, p) => sum + (p.points || 0), 0);
    } else if (logic === 'defencePoints') {
      score = picks.filter(p => p.type === 2).reduce((sum, p) => sum + (p.points || 0), 0);
    } else if (logic === 'midfieldPoints') {
      score = picks.filter(p => p.type === 3).reduce((sum, p) => sum + (p.points || 0), 0);
    } else if (logic === 'forwardPoints') {
      score = picks.filter(p => p.type === 4).reduce((sum, p) => sum + (p.points || 0), 0);
    } else if (logic === 'chipPerformance') {
      score = data.chip ? (data.total * 1.4) : data.total; // slight boost for chip use
    } else if (logic === 'highestTotal') {
      score = data.total;
    } else {
      score = data.total;
    }

    if (score > bestScore) {
      bestScore = score;
      bests = [s.managers.find(mm => mm.id === pid)];
    } else if (score === bestScore) {
      const mgr = s.managers.find(mm => mm.id === pid);
      if (mgr && !bests.some(b => b.id === mgr.id)) bests.push(mgr);
    }
  }
  // Zero and negative scores are valid; a tie splits the funded pot.
  return bests.length&&bests.every(Boolean)?bests:null;
}

async function autoSettleBeefs(round) {
  const s = await loadStore();
  if (!round || round < 1) {
    console.log(`[AUTO BEEF] Skipping auto-settle for pre-season/invalid round ${round} (season not started)`);
    return;
  }
  const toSettle = (s.beefs || []).filter(b =>
    b.status === 'accepted' &&
    Number(b.joinDeadline) === round &&
    b.autoSettle === true &&
    !['settled', 'declined', 'cancelled'].includes(b.status)
  );
  if (!toSettle.length) return;

  console.log(`[AUTO BEEF] Checking ${toSettle.length} beefs for round ${round} auto-resolve using FPL picks data`);
  for (const beef of toSettle) {
    try {
      // Only auto if final data exists for all participants (prevents wrong settlement on incomplete data)
      const parts = [...new Set([beef.proposerId, ...(beef.opponentIds || []), ...(beef.participants || [])].filter(Boolean))].filter(id=>Number(beef.paidBy?.[id]?.amount)>=Number(beef.stake));
      if(parts.length<2||!beef.prizePot)continue;
      const hasFinalData = parts.every(pid => {
        const sc = (s.scores || []).find(sc => sc.managerId === pid && sc.competition === 'fpl' && Number(sc.round) === round && sc.isFinal && sc.source==='official-fpl' && !sc.simulated && Number.isFinite(sc.points));
        const picks=sc?.picks||sc?.extra?.picks;
        return !!sc&&(BEEF_LOGIC_MAP[beef.category]==='highestTotal'||(Array.isArray(picks)&&picks.length===15&&picks.every(p=>Number.isFinite(p.points))));
      });
      if (!hasFinalData) {
        console.log(`[AUTO BEEF] Skipping ${beef.id} - not all final data for round ${round}`);
        continue;
      }
      const winners = computeBeefWinner(beef, round, s);
      if (winners && winners.length > 0) {
        if (winners.length === 1) {
          const ok = await settleBeef(beef.id, winners[0].id);
          if (ok) {
            await logEvent('beef_auto_settled', { beefId: beef.id, winner: winners[0].id, round, category: beef.category });
          }
        } else {
          const ok = await settleBeefTied(beef.id, winners.map(w => w.id));
          if (ok) {
            await logEvent('beef_auto_settled', { beefId: beef.id, winners: winners.map(w => w.id), round, category: beef.category, tie: true });
          }
        }
      }
    } catch (e) {
      console.warn('[AUTO BEEF] resolve failed for', beef.id, e.message);
    }
  }
}

// End-of-season one-off awards: H2H pot (if fplH2h ID set), plus 1st/2nd league runner-up pots (funded 60/40 by immediate house cuts on paid beefs/sponsors).
// Uses exact teamId matching from FPL league standings API so no manual mapping issues.
async function settleEndOfSeasonH2HAndRunners() {
  const s = await loadStore();
  const notificationBefore = notificationLedgerIds(s);
  const lids = s.settings.leagueIds || {};
  let awarded = [];

  // H2H - one off at season end
  if (lids.fplH2h) {
    const data = await fetchFplLeagueStandings(lids.fplH2h, true);
    const results = data && data.standings && data.standings.results ? data.standings.results : [];
    if (results.length > 0) {
      const top = results[0];
      const h2hWinner = s.managers.find(m => m.fpl && String(m.fpl.teamId) === String(top.entry));
      const pot = s.settings.h2hOverallPot || 0;
      if (h2hWinner && pot > 0) {
        s.ledger.push({
          id: generateId('ldg'),
          type: 'h2h_season_win',
          managerId: h2hWinner.id,
          amount: pot,
          note: 'End of season H2H winner (one-off from extra 1k contributions + boosts)'
        });
        s.settings.h2hOverallPot = 0;
        awarded.push({ type: 'h2h', manager: h2hWinner.displayName, amount: pot });
      }
    }
  }

  // First and second runner up pots funded directly by 60/40 of house cuts (immediate on paid beefs/sponsors)
  const firstPot = s.settings.firstRunnerUpPot || 0;
  const secondPot = s.settings.secondRunnerUpPot || 0;
  if (lids.fplClassic) {
    const data = await fetchFplLeagueStandings(lids.fplClassic, false);
    const results = data && data.standings && data.standings.results ? data.standings.results : [];
    if (results.length >= 3) {
      const r1 = results[1];
      const r2 = results[2];
      const mgr1 = s.managers.find(m => m.fpl && String(m.fpl.teamId) === String(r1.entry));
      const mgr2 = s.managers.find(m => m.fpl && String(m.fpl.teamId) === String(r2.entry));

      if (mgr1 && firstPot > 0) {
        s.ledger.push({ id: generateId('ldg'), type: 'first_runner_up', managerId: mgr1.id, amount: firstPot, note: '1st League Runner Up from house cuts (60%)' });
        s.settings.firstRunnerUpPot = 0;
        awarded.push({ type: 'runner1', manager: mgr1.displayName, amount: firstPot });
      }
      if (mgr2 && secondPot > 0) {
        s.ledger.push({ id: generateId('ldg'), type: 'second_runner_up', managerId: mgr2.id, amount: secondPot, note: '2nd League Runner Up from house cuts (40%)' });
        s.settings.secondRunnerUpPot = 0;
        awarded.push({ type: 'runner2', manager: mgr2.displayName, amount: secondPot });
      }
    }
  } else {
    // Fallback using internal scores
    const sorted = [...s.managers].map(m => {
      const tot = (s.scores || []).filter(sc => sc.managerId === m.id && sc.competition === 'fpl').reduce((a,sc) => a + (sc.points||0), 0);
      return { m, tot };
    }).sort((a,b) => b.tot - a.tot);
    if (sorted.length >= 3) {
      if (firstPot > 0) {
        s.ledger.push({ id: generateId('ldg'), type: 'first_runner_up', managerId: sorted[1].m.id, amount: firstPot, note: '1st Runner Up (fallback)' });
        s.settings.firstRunnerUpPot = 0;
        awarded.push({ type: 'runner1-fb', manager: sorted[1].m.displayName, amount: firstPot });
      }
      if (secondPot > 0) {
        s.ledger.push({ id: generateId('ldg'), type: 'second_runner_up', managerId: sorted[2].m.id, amount: secondPot, note: '2nd Runner Up (fallback)' });
        s.settings.secondRunnerUpPot = 0;
        awarded.push({ type: 'runner2-fb', manager: sorted[2].m.displayName, amount: secondPot });
      }
    }
  }

  if (awarded.length) {
    await persistStore();
    await logEvent('end_of_season_awards', { awarded });
    queueNewLedgerNotice(s, notificationBefore,{kind:'season',key:'fpl-h2h-runners',label:'FPL SEASON AWARDS',audience:getEligibleManagers('fpl').map(m=>m.id)},['h2h_season_win','first_runner_up','second_runner_up']);
  }
  return awarded;
}

async function settleSponsoredAwards(round) {
  const s=await loadStore(), rows=finalRoundScores(s,"fpl",round);
  if(!rows)return;
  const byTarget=new Map();
  for(const sp of s.sponsorships||[]){
    if(sp.status!=="active"||Number(sp.round)!==round||!Number.isFinite(sp.netAmount)||sp.netAmount<=0)continue;
    const target=String(sp.target||"").replace(/^preset:/,"");
    if(!BEEF_LOGIC_MAP[target])continue;
    if(!byTarget.has(target))byTarget.set(target,[]);
    byTarget.get(target).push(sp);
  }
  for(const [target,sponsors] of byTarget){
    const logic=BEEF_LOGIC_MAP[target];
    const metrics=rows.map(sc=>{
      const picks=sc.picks||sc.extra?.picks||[];
      if(logic!=="highestTotal"&&(!(picks.length===15)||picks.some(p=>!Number.isFinite(p.points))))return null;
      const total=sc.points,chip=sc.activeChip||sc.extra?.activeChip;
      const value=logic==="highestCaptain"?(picks.find(p=>p.multiplier>1)?.points||0):logic==="highestBench"?picks.filter(p=>p.position>11).reduce((n,p)=>n+p.points,0):logic==="defencePoints"?picks.filter(p=>p.type===2).reduce((n,p)=>n+p.points,0):logic==="midfieldPoints"?picks.filter(p=>p.type===3).reduce((n,p)=>n+p.points,0):logic==="forwardPoints"?picks.filter(p=>p.type===4).reduce((n,p)=>n+p.points,0):logic==="chipPerformance"?(chip?total*1.4:total):total;
      return {id:sc.managerId,value};
    });
    if(metrics.some(x=>!x))continue;
    const best=Math.max(...metrics.map(m=>m.value)),winners=metrics.filter(m=>m.value===best).sort((a,b)=>a.id.localeCompare(b.id));
    if(!winners.length)continue;
    for(const sp of sponsors){
      if((s.ledger||[]).some(l=>l.sponsorshipId===sp.id)){sp.status="settled";continue;}
      const pot=Math.floor(sp.netAmount),share=Math.floor(pot/winners.length);
      const before=notificationLedgerIds(s);
      winners.forEach((w,i)=>s.ledger.push({id:generateId("ldg"),type:"award_win",managerId:w.id,competition:"fpl",round,sponsorshipId:sp.id,amount:share+(i===0?pot-share*winners.length:0),note:"Won "+target+" sponsored by "+sp.sponsor,at:nowISO()}));
      sp.status="settled";sp.settledAt=nowISO();
      await persistStore();
      // Sponsored award results are included in the consolidated GW email.
      await queueAdminBackup("sponsor-"+sp.id);
    }
  }
}

// Settle a beef: total pot = #participants * stake. 90% to winner, 10% house cut immediate to 1st/2nd runner-up pots (60/40).
async function settleBeef(beefId, winnerManagerId) {
  const s = await loadStore();
  const notificationBefore = notificationLedgerIds(s);
  const beef = (s.beefs || []).find(b => b.id === beefId);
  if (!beef || ['settled', 'declined','cancelled'].includes(beef.status)) return false;
  const winner = s.managers.find(m => m.id === winnerManagerId);
  if (!winner) return false;

  // Use pre-reserved prize pot (90% after immediate cuts on payments). Cuts already reflected in first/second runner-up pots.
  const winnerShare = beef.prizePot || 0;

  s.ledger.push({
    id: generateId("ldg"),
    type: "beef_win",
    managerId: winner.id,
    beefId: beef.id,
    competition: "fpl",
    round: Number(beef.joinDeadline)||0,
    amount: winnerShare,
    note: `Won beef "${beef.category}" — 90% pot (cuts already taken immediately on stakes)`,
    at: nowISO()
  });

  beef.status = "settled";
  beef.winner = winner.displayName;
  beef.winnerId = winner.id;
  beef.winnerIds = [];
  beef.settlementId = null;
  beef.settledAt = nowISO();

  writeAtomicCollection('beefs', s.beefs || []);
  await persistStore();
  await logEvent("beef_settled", { beefId, winner: winner.id, winnerShare });
  // Round-linked beef results are sent with the consolidated GW email.
  if(!Number(beef.joinDeadline))queueNewLedgerNotice(s,notificationBefore,{kind:"beef",key:beefId,label:"BEEF: "+beef.category,audience:Object.keys(beef.paidBy||{})},["beef_win"]);
  await queueAdminBackup("beef-"+beefId);
  return true;
}

async function settleBeefTied(beefId, winnerIds) {
  const s = await loadStore();
  const notificationBefore = notificationLedgerIds(s);
  const beef = (s.beefs || []).find(b => b.id === beefId);
  if (!beef || ['settled', 'declined','cancelled'].includes(beef.status)) return false;
  if (!winnerIds || winnerIds.length === 0) return false;

  const winnerShare = beef.prizePot || 0;
  const settlementId = generateId("beefsettle");
  const num = winnerIds.length;
  const baseShare = Math.floor(winnerShare / num);

  winnerIds.forEach((wid, idx) => {
    const w = s.managers.find(m => m.id === wid);
    if (!w) return;
    const amt = (idx === num - 1) ? (winnerShare - baseShare * (num - 1)) : baseShare;
    s.ledger.push({
      id: generateId("ldg"),
      type: "beef_win",
      managerId: w.id,
      beefId: beef.id,
      settlementId,
      competition: "fpl",
      round: Number(beef.joinDeadline)||0,
      amount: amt,
      note: `Won beef "${beef.category}" (tied split of 90% pot, house cut already taken)`,
      at: nowISO()
    });
  });

  beef.status = "settled";
  beef.winner = winnerIds.map(id => {
    const m = s.managers.find(mm => mm.id === id);
    return m ? m.displayName : id;
  }).join(' & ');
  beef.winnerIds = winnerIds;
  beef.winnerId = null;
  beef.settlementId = settlementId;
  beef.settledAt = nowISO();

  writeAtomicCollection('beefs', s.beefs || []);
  await persistStore();
  await logEvent("beef_settled", { beefId, winners: winnerIds, winnerShare, tie: true });
  // Round-linked beef results are sent with the consolidated GW email.
  if(!Number(beef.joinDeadline))queueNewLedgerNotice(s,notificationBefore,{kind:"beef",key:beefId,label:"BEEF: "+beef.category,audience:Object.keys(beef.paidBy||{})},["beef_win"]);
  await queueAdminBackup("beef-"+beefId);
  return true;
}

async function cancelBeef(beefId) {
  const s = await loadStore();
  const beef = (s.beefs || []).find(b => b.id === beefId);
  if (!beef || beef.status === 'cancelled') return false;

  const wasSettled = beef.status === 'settled';
  // Never guess amounts for old unlinked tied payouts. Reverse only exact credits from this settlement.
  if(wasSettled && Array.isArray(beef.winnerIds) && beef.winnerIds.length>1){
    if(!beef.settlementId)return false;
    const credits=(s.ledger||[]).filter(l=>l.type==="beef_win"&&l.beefId===beef.id&&l.settlementId===beef.settlementId);
    const winnerIds=new Set(beef.winnerIds);
    if(credits.length!==winnerIds.size||new Set(credits.map(l=>l.managerId)).size!==winnerIds.size||
       credits.some(l=>!winnerIds.has(l.managerId)||!Number.isFinite(l.amount)||l.amount<0)||
       credits.reduce((sum,l)=>sum+l.amount,0)!==Number(beef.prizePot))return false;
    for(const l of credits)s.ledger.push({id:generateId("ldg"),type:"beef_win_reversal",managerId:l.managerId,beefId:beef.id,settlementId:beef.settlementId,competition:"fpl",round:Number(beef.joinDeadline)||0,amount:-l.amount,note:"Reversed tied beef settlement",at:nowISO()});
    beef.winnerIds=[];beef.winner=null;beef.winnerId=null;beef.settlementId=null;beef.settledAt=null;
  }

  if (beef.paidBy) {
    if (!wasSettled) {
      // Full cancel of the bet (not yet settled): refund stakes to payers and reverse house cuts
      Object.entries(beef.paidBy).forEach(([pid, p]) => {
        if (p.amount > 0) {
          s.ledger.push({
            id: generateId("ldg"),
            type: "beef_refund",
            managerId: pid,
            amount: p.amount,
            note: `Full refund for cancelled beef "${beef.category}" (stake returned to wallet)`,
            at: nowISO()
          });
          // Reverse the house cut 50/30/20 since cancelled
          const cut = Math.floor(p.amount * 0.1);
          const rf = Math.floor(cut * 0.5);
          const rs = Math.floor(cut * 0.3);
          const rh = cut - rf - rs;
          s.settings.firstRunnerUpPot = Math.max(0, (s.settings.firstRunnerUpPot || 0) - rf);
          s.settings.secondRunnerUpPot = Math.max(0, (s.settings.secondRunnerUpPot || 0) - rs);
          s.settings.houseFplAdmin = Math.max(0, (s.settings.houseFplAdmin || 0) - rh);
          s.ledger.push({
            id: generateId("ldg"),
            type: "runner_up_fund",
            managerId: "system",
            amount: cut,
            note: `Reversed house cut 60/40 on refund for cancelled beef "${beef.category}"`,
            at: nowISO()
          });
        }
      });
    } else {
      // Undoing a wrong settlement only: do NOT touch stakes or house cuts again
      // (cuts were taken at payment time; we only fix the distribution of the beef pot)
    }
  }

  // If it was already settled wrongly (e.g. auto before season), deduct from the wrongly credited manager
  // by reversing the win. The pot (prizePot on the beef) remains available for correct settlement.
  if (wasSettled && beef.winnerId) {
    const winShare = beef.prizePot || 0;
    if (winShare > 0) {
      s.ledger.push({
        id: generateId("ldg"),
        type: "beef_win_reversal",
        managerId: beef.winnerId,
        amount: -winShare,
        note: `Reversed wrong auto-settlement for beef "${beef.category}" (deducted from wrong winner, pot restored for correct settlement)`,
        at: nowISO()
      });
    }
    // clear winner info so it can be re-settled
    beef.winner = null;
    beef.winnerId = null;
    beef.settledAt = null;
  }

  if (wasSettled) {
    // For undoing wrong settlement (not full cancel of the beef itself), revert to accepted
    // so the beef becomes active/visible again and can be correctly settled.
    // No stake refund or cut re-add (as per above).
    beef.status = "accepted";
  } else {
    beef.status = "cancelled";
    beef.cancelledAt = nowISO();
  }

  writeAtomicCollection('beefs', s.beefs || []);
  await persistStore();
  await logEvent("beef_cancelled", { beefId });
  return true;
}

let settlementTail=Promise.resolve();
async function autoSettleIfNeeded(comp="all", events=null) {
  const task=settlementTail.then(async()=>{
    const s=await loadStore();
    if(comp!=="ucl") {
      const official=events || (await safeFetchJSON(FPL_BASE+"/bootstrap-static/"))?.events;
      if(official?.length) {
        fplEvents=official;
        await maintainWeeklyEntries(s,official);
        for(const event of official.filter(officialFplFinal).sort((a,b)=>a.id-b.id)){
          const round=Number(event.id);
          await autoSettleBeefs(round);
          if(!finalRoundScores(s,"fpl",round))continue;
          await settleWeeklyPot("fpl",round,{events:official});
          await settleSponsoredAwards(round);
          await settleAutomaticPredictions(s,round);
          if(round===14)await reconcileAuditedGW14Prediction(s,event);
        }
        queueFplInformational(official);
        if(official.some(e=>e.id===38&&officialFplFinal(e))&&finalRoundScores(s,"fpl",38))await settleEndOfSeasonH2HAndRunners();
      }
    }
    if(comp!=="fpl"){
      for(let md=1;md<=17;md++) if(finalRoundScores(s,"ucl",md))await settleWeeklyPot("ucl",md);
      if(Array.from({length:17},(_,i)=>i+1).every(md=>finalRoundScores(s,"ucl",md)))await settleUclEndOfSeason();
    }
  });
  settlementTail=task.catch(e=>console.error("[SETTLE] scan failed",e.message));
  return task;
}
function nextOpenEvent(events=fplEvents) {
  return events.filter(e=>!e.finished&&Date.parse(e.deadline_time)>Date.now()).sort((a,b)=>a.id-b.id)[0]||null;
}
function entryDeadlinePassed(round, savedDeadline) {
  const deadline=Date.parse(fplEvents.find(e=>Number(e.id)===Number(round))?.deadline_time||savedDeadline||"");
  return !Number.isFinite(deadline)||Date.now()>=deadline;
}

// Open answer bank: frozen question and entity IDs, exact answers only.
const OPEN_PREDICTION_BANK=[
 ["player-top","player","Who will be the highest-scoring FPL player?"],
 ["fixture-score","score","Predict the exact final score"],
 ["goals-total","number","How many goals will be scored across the gameweek?"],
 ["defender-top","player","Who will be the highest-scoring FPL defender?"],
 ["player-max","number","How many FPL points will the highest-scoring player earn?"],
 ["club-top","club","Which Premier League club will score the most goals?"],
 ["manager-top","manager","Who will be the highest-scoring DLeague manager?"],
 ["manager-max","number","Predict the exact winning DLeague gameweek score."],
 ["clean-sheets","number","How many clean sheets will be recorded across gameweek fixtures?"],
 ["draws","number","How many Premier League fixtures will end in draws?"],
 ["keeper-top","player","Who will be the highest-scoring FPL goalkeeper?"],
 ["double-digits","number","How many FPL players will score 10 or more points?"],
 ["average-exact","number","Predict the official FPL gameweek average."],
 ["midfielder-top","player","Who will be the highest-scoring FPL midfielder?"],
 ["multi-goals","number","How many players will score two or more goals across the gameweek?"],
 ["player-exact","number","Predict the exact FPL points of"],
 ["club-goals","number","How many goals will this club score across the gameweek:"],
 ["forward-top","player","Who will be the highest-scoring FPL forward?"],
 ["managers-80","number","How many paid DLeague managers will score 80 points or more?"],
 ["h2h-margin","manager","Which paid DLeague manager will record the biggest official H2H victory?"]
];
function predictionEntityChoices(items){
  const counts=new Map();for(const x of items)counts.set(x.label,(counts.get(x.label)||0)+1);
  return items.map(x=>({id:String(x.id),label:counts.get(x.label)>1?x.label+" (#"+x.id+")":x.label}));
}
async function buildOpenPrediction(s,event){
  const round=Number(event.id),boot=await safeFetchJSON(FPL_BASE+"/bootstrap-static/");
  if(!Array.isArray(boot?.elements)||!Array.isArray(boot?.teams))return null;
  const fixtures=await safeFetchJSON(FPL_BASE+"/fixtures/?event="+round);
  const teams=boot.teams,players=boot.elements.filter(p=>p.id&&p.web_name&&p.team&&p.element_type);
  const paid=paidNoticeManagers(s,"fpl");
  if(paid.length<2)return null; // never create a question from an empty/recovery-only store
  const names=new Map(teams.map(t=>[t.id,t.name]));
  const recent=getPredictionsList(s).filter(p=>p.round<round).sort((a,b)=>b.round-a.round).slice(0,4).map(p=>p.metric);
  for(let i=0;i<OPEN_PREDICTION_BANK.length;i++){
    const [metric,answerType,base]=OPEN_PREDICTION_BANK[(round-1+i)%OPEN_PREDICTION_BANK.length];
    if(recent.includes(metric))continue;
    if(metric==="h2h-margin"&&!/^[1-9]\d*$/.test(String(s.settings.leagueIds?.fplH2h||"")))continue;
    if(["fixture-score","goals-total","club-top","clean-sheets","draws","club-goals"].includes(metric)&&(!Array.isArray(fixtures)||!fixtures.length))continue;
    if(["manager-top","manager-max","managers-80","h2h-margin"].includes(metric)&&paid.length<2)continue;
    let title=base,choices=[],target=null;
    if(answerType==="player"){
      const pos={"keeper-top":1,"defender-top":2,"midfielder-top":3,"forward-top":4}[metric];
      choices=predictionEntityChoices(players.filter(p=>!pos||p.element_type===pos).map(p=>({id:p.id,label:p.web_name+" ("+(names.get(p.team)||"Club")+")"})));
    }else if(answerType==="club")choices=predictionEntityChoices(teams.map(t=>({id:t.id,label:t.name})));
    else if(answerType==="manager")choices=predictionEntityChoices(paid.map(m=>({id:m.id,label:m.displayName||"Manager"})));
    if(["player","club","manager"].includes(answerType)&&choices.length<2)continue;
    if(metric==="fixture-score"){
      const f=fixtures.slice().sort((a,b)=>Math.abs((a.team_h_difficulty||3)-(a.team_a_difficulty||3))-Math.abs((b.team_h_difficulty||3)-(b.team_a_difficulty||3))||a.id-b.id)[0];
      target={fixtureId:f.id,home:names.get(f.team_h),away:names.get(f.team_a)};if(!target.home||!target.away)continue;
      title=base+": "+target.home+" vs "+target.away+".";
    }
    if(metric==="player-exact"){
      const p=players.filter(p=>p.status==="a"&&Number(p.chance_of_playing_next_round??100)>=75).sort((a,b)=>Number(b.selected_by_percent||0)-Number(a.selected_by_percent||0))[0];if(!p)continue;
      target={playerId:p.id,label:p.web_name+" ("+names.get(p.team)+")"};title=base+" "+target.label+".";
    }
    if(metric==="club-goals"){
      const f=fixtures[0];target={clubId:f.team_h,label:names.get(f.team_h)};if(!target.label)continue;title=base+" "+target.label+"?";
    }
    return {id:"auto-fpl-gw-"+round,round,deadlineAt:event.deadline_time,metric,answerType,choices,target,title:"GW"+round+": "+title,prize:5000,options:[],status:"open",votes:[],winners:[],createdAt:nowISO()};
  }
  return null;
}
function canonicalPredictionAnswer(p,raw){
  const t=String(raw||"").trim();
  if(p.answerType==="number")return /^-?\d{1,4}$/.test(t)&&Number(t)>=-100&&Number(t)<=9999?String(Number(t)):null;
  if(p.answerType==="score"){const m=t.match(/^(\d{1,2})\s*[-:–]\s*(\d{1,2})$/);return m?Number(m[1])+"-"+Number(m[2]):null;}
  if(p.choices?.length){const found=p.choices.find(x=>x.label.toLowerCase()===t.toLowerCase());return found?.label||null;}
  return null;
}
async function resolveOpenPrediction(p,rows,event,s){
  const metric=p.metric,number=n=>Number.isFinite(n)?[String(n)]:null;
  const tied=(data,val)=>{if(!data.length||data.some(x=>!Number.isFinite(val(x))))return null;const max=Math.max(...data.map(val));const ids=new Set(data.filter(x=>val(x)===max).map(x=>String(x.id)));const labels=(p.choices||[]).filter(x=>ids.has(String(x.id))).map(x=>x.label);return labels.length?labels:null;};
  if(metric==="manager-top")return tied(rows.map(r=>({...r,id:r.managerId})),r=>r.points);
  if(metric==="manager-max")return number(Math.max(...rows.map(r=>r.points)));
  if(metric==="managers-80")return number(rows.filter(r=>r.points>=80).length);
  if(metric==="average-exact")return number(event.average_entry_score);
  if(metric==="h2h-margin"){
    const league=String(s.settings.leagueIds?.fplH2h||""),map=new Map(s.managers.filter(m=>m.fpl?.teamId).map(m=>[String(m.fpl.teamId),m.id])),results=[];
    if(!/^[1-9]\d*$/.test(league))return null;
    for(let page=1;page<=20;page++){
      const d=await safeFetchJSON(FPL_BASE+"/leagues-h2h-matches/league/"+league+"/?event="+p.round+"&page="+page);
      if(!Array.isArray(d?.results)||typeof d.has_next!=="boolean")return null;
      for(const m of d.results){if(Number(m.event)!==p.round)continue;if(!Number.isFinite(m.entry_1_points)||!Number.isFinite(m.entry_2_points))return null;
        const delta=m.entry_1_points-m.entry_2_points,id=map.get(String(delta>0?m.entry_1_entry:m.entry_2_entry));if(delta&&id&&(p.choices||[]).some(x=>x.id===String(id)))results.push({id,margin:Math.abs(delta)});
      }
      if(!d.has_next)return results.length?tied(results,x=>x.margin):[];
    }
    return null;
  }
  if(["fixture-score","goals-total","club-top","clean-sheets","draws","club-goals"].includes(metric)){
    const f=await safeFetchJSON(FPL_BASE+"/fixtures/?event="+p.round);
    if(!Array.isArray(f)||!f.length||f.some(x=>!x.finished||!Number.isFinite(x.team_h_score)||!Number.isFinite(x.team_a_score)))return null;
    if(metric==="fixture-score"){const x=f.find(x=>x.id===p.target.fixtureId);return x?[x.team_h_score+"-"+x.team_a_score]:[];}
    if(metric==="goals-total")return number(f.reduce((n,x)=>n+x.team_h_score+x.team_a_score,0));
    if(metric==="clean-sheets")return number(f.reduce((n,x)=>n+Number(x.team_h_score===0)+Number(x.team_a_score===0),0));
    if(metric==="draws")return number(f.filter(x=>x.team_h_score===x.team_a_score).length);
    const scores=new Map();for(const x of f){scores.set(x.team_h,(scores.get(x.team_h)||0)+x.team_h_score);scores.set(x.team_a,(scores.get(x.team_a)||0)+x.team_a_score);}
    if(metric==="club-goals")return scores.has(p.target.clubId)?number(scores.get(p.target.clubId)):[];
    return tied([...scores].map(([id,goals])=>({id,goals})),x=>x.goals);
  }
  const live=await safeFetchJSON(FPL_BASE+"/event/"+p.round+"/live/");
  if(!Array.isArray(live?.elements)||!live.elements.length||live.elements.some(x=>!Number.isFinite(x.stats?.total_points)))return null;
  const players=live.elements;
  if(metric==="player-max")return number(Math.max(...players.map(x=>x.stats.total_points)));
  if(metric==="double-digits")return number(players.filter(x=>x.stats.total_points>=10).length);
  if(metric==="multi-goals"){if(players.some(x=>!Number.isFinite(x.stats.goals_scored)))return null;return number(players.filter(x=>x.stats.goals_scored>=2).length);}
  if(metric==="player-exact"){const x=players.find(x=>x.id===p.target.playerId);return x?number(x.stats.total_points):[];}
  if(p.answerType==="player"){const allowed=new Set(p.choices.map(x=>String(x.id)));const eligible=players.filter(x=>allowed.has(String(x.id)));return tied(eligible,x=>x.stats.total_points);}
  return null;
}

async function maintainWeeklyEntries(s, events) {
  let dirty=false;
  // A restored preset may lack the flag; preserve explicit manual settings and never infer a custom category.
  for(const b of s.beefs||[])if(b.autoSettle==null&&b.status==="accepted"&&Number.isInteger(Number(b.joinDeadline))&&Number(b.joinDeadline)>0&&Object.prototype.hasOwnProperty.call(BEEF_LOGIC_MAP,b.category)){
    b.autoSettle=true;dirty=true;
  }
  for(const b of s.beefs||[]) if(["proposed","accepted"].includes(b.status)&&!b.locked&&b.joinDeadline&&entryDeadlinePassed(b.joinDeadline,b.deadlineAt)){
    b.locked=true;b.lockedAt=nowISO();dirty=true;
  }
  if (PREDICTIONS_DISABLED || s.settings?.predictionsDisabled) {
    const list = getPredictionsList(s);
    for (const p of list) {
      if (p.status === "open") {
        p.status = "suspended"; p.suspendedAt = nowISO();
        p.suspendedReason = "Predictions paused; previous entries retained for review.";
        dirty = true;
      }
    }
    if (dirty) await persistStore();
    return;
  }
  const list=getPredictionsList(s);
  for(const p of list) if(p.status==="open"&&p.round&&entryDeadlinePassed(p.round,p.deadlineAt)){
    p.status="locked";p.lockedAt=nowISO();dirty=true;
  }
  const next=nextOpenEvent(events);
  // Preserve legacy votes and prizes for manual review; do not let an undated poll block future GWs.
  if(next&&!list.some(p=>Number(p.round)===next.id&&p.status!=="superseded")){
    for(const old of list)if(old.status==="open"&&!old.round){old.status="locked";old.lockedAt=nowISO();old.needsReview=true;dirty=true;}
    const prediction=await buildOpenPrediction(s,next);
    if(prediction){list.push(prediction);dirty=true;}
  }
  if(dirty)await persistStore();
  for(const p of list)if(p.metric&&p.status==="open")queuePredictionLaunch(p);
}
async function settleAutomaticPredictions(s,round){
  if (PREDICTIONS_DISABLED || s.settings?.predictionsDisabled) return;
  const rows=finalRoundScores(s,"fpl",round);
  const event=fplEvents.find(e=>Number(e.id)===round&&officialFplFinal(e));
  if(!rows||!event)return;
  for(const pred of getPredictionsList(s).filter(p=>p.metric&&Number(p.round)===round&&["open","locked"].includes(p.status))){
    const avg=event.average_entry_score;
    let answer,answers;
    if(pred.answerType){answers=await resolveOpenPrediction(pred,rows,event,s);if(answers===null)continue;answer=answers.length?answers.join(" / "):"Void — no verifiable winning answer";}
    else if(pred.metric==="top-score"){const max=Math.max(...rows.map(r=>r.points));answer=max<70?"Under 70":max<90?"70–89":"90 or more";}
    else if(!Number.isFinite(avg))continue;
    else if(pred.metric==="average")answer=avg<45?"Under 45":avg<60?"45–59":"60 or more";
    else if(pred.metric==="above-average"){const n=rows.filter(r=>r.points>avg).length;answer=n*2<rows.length?"Less than half":n*2===rows.length?"Exactly half":"More than half";}
    else continue;
    // A historical commissioner entry missing approval metadata needs review, not a silent no-winner settlement.
    if((pred.votes||[]).some(v=>v.enteredByAdmin===true&&!predictionVoteEligible(pred,v))){
      console.warn("[PREDICTION] commissioner eligibility review required "+pred.id);continue;
    }
    const eligible=new Set(rows.map(r=>r.managerId));
    const winners=[...new Set((pred.votes||[]).filter(v=>eligible.has(v.managerId)&&(answers?answers.includes(v.text):v.text===answer)&&predictionVoteEligible(pred,v)).map(v=>v.managerId))].sort();
    if((s.ledger||[]).some(l=>l.predictionId===pred.id)){console.warn("[PREDICTION] ledger already exists "+pred.id);continue;}
    const prize=Math.max(0,Math.floor(Number(pred.prize)||0));
    pred.winners=winners.map((id,i)=>{
      const amount=Math.floor(prize/winners.length)+(i===0?prize%winners.length:0);
      s.ledger.push({id:generateId("ldg"),type:"prediction_win",managerId:id,competition:"fpl",round,predictionId:pred.id,amount,note:"Prediction of the Week: "+pred.title,at:nowISO()});
      return {managerId:id,displayName:s.managers.find(m=>m.id===id)?.displayName||id,amount};
    });
    pred.status="settled";pred.settledAt=nowISO();pred.noWinner=!winners.length;pred.answer=answer;pred.voided=Array.isArray(answers)&&!answers.length;
    await persistStore();
    // Round-linked results are included in the single consolidated GW email.
    await queueAdminBackup("prediction-"+pred.id);
  }
}
// One-time, fail-closed reconciliation of the audited GW14 no-winner result.
const GW14_REPAIR_KEY="gw14-commissioner-eligibility-2026-12-08";
function gw14RepairPlan(s,p,rows,event,fixtures,answers){
  const deadline="2026-12-05T11:00:00.000Z",batch="2026-12-05T11:16:20.015Z",kickoff="2026-12-05T12:30:00.000Z";
  if(!p?.id||p.round!==14||p.metric!=="midfielder-top"||p.answerType!=="player"||p.status!=="settled"||p.noWinner!==true||p.voided!==false||p.prize!==5000||p.deadlineAt!==deadline||p.settledAt!=="2026-12-07T12:16:42.265Z"||p.reconciliation||p.winners?.length!==0)return null;
  if(event?.id!==14||event.finished!==true||event.data_checked!==true||Date.parse(event.deadline_time)!==Date.parse(deadline))return null;
  if(!Array.isArray(fixtures)||!fixtures.length||fixtures.some(f=>f.event!==14||f.finished!==true||!Number.isFinite(Date.parse(f.kickoff_time)))||Math.min(...fixtures.map(f=>Date.parse(f.kickoff_time)))!==Date.parse(kickoff))return null;
  if(!Array.isArray(answers)||answers.length!==2||!answers.includes((p.choices||[]).find(c=>String(c.id)==="159")?.label)||!answers.includes((p.choices||[]).find(c=>String(c.id)==="426")?.label)||p.answer!==answers.join(" / "))return null;
  if(!Array.isArray(rows)||!rows.length||!Array.isArray(p.votes)||p.votes.length!==7||new Set(p.votes.map(v=>v.managerId)).size!==7)return null;
  const eligible=new Set(rows.map(r=>r.managerId)),choices=new Set((p.choices||[]).map(c=>c.label));
  if(p.votes.some(v=>!eligible.has(v.managerId)||!choices.has(v.text)||v.enteredByAdmin!==true))return null;
  if((s.ledger||[]).some(l=>l.predictionId===p.id||(l.type==="prediction_win"&&(Number(l.round)===14||String(l.note||"").includes(p.title)))))return null;
  const affected=p.votes.filter(v=>v.at===batch&&v.adminLateApproved!==true&&!v.adminLateKickoffAt&&!v.adminLateReason);
  if(affected.length!==4||p.votes.filter(v=>!affected.includes(v)).some(v=>v.at!=="2026-12-05T12:26:53.886Z"||!predictionVoteEligible(p,v)||Date.parse(v.adminLateKickoffAt)!==Date.parse(kickoff)))return null;
  const winners=p.votes.filter(v=>answers.includes(v.text)&&(affected.includes(v)||predictionVoteEligible(p,v)));
  if(winners.length!==1||!affected.includes(winners[0])||winners[0].text!==(p.choices||[]).find(c=>String(c.id)==="426")?.label)return null;
  return {affected,winner:winners[0],kickoff};
}
function gw14CorrectionDetails(s){
  const matches=(s.settings?.predictions||[]).filter(p=>p.round===14&&p.reconciliation?.key===GW14_REPAIR_KEY);
  const p=matches.length===1?matches[0]:null;
  if(!p||p.status!=="settled"||p.noWinner!==false||p.winners?.length!==1)return null;
  const w=p.winners[0],credits=(s.ledger||[]).filter(l=>l.predictionId===p.id);
  if(credits.length!==1||credits[0].type!=="prediction_win"||credits[0].competition!=="fpl"||credits[0].round!==14||credits[0].managerId!==w.managerId||credits[0].amount!==5000||w.amount!==5000||credits[0].correctionKey!==GW14_REPAIR_KEY)return null;
  return {winner:w.managerId,name:s.managers.find(m=>m.id===w.managerId)?.displayName||"Manager"};
}
function queueGW14Correction(){
  const snap=notificationSnapshot();if(!snap||!gw14CorrectionDetails(snap))return;
  queueInformationalNotice({key:GW14_REPAIR_KEY,build:async s=>{
    const r=gw14CorrectionDetails(s);if(!r)return [];
    return paidNoticeManagers(s,"fpl").map(m=>({email:m.email,title:"GW14 PREDICTION CORRECTION",label:"OFFICIAL CORRECTION",subject:"DLeague | GW14 prediction result corrected",lines:[
      "Hello "+m.displayName+",",
      "The original GW14 prediction announcement incorrectly reported no winner. Four commissioner-entered picks submitted before kickoff were excluded because approval metadata was missing.",
      "Correct answers: Bruno Fernandes and Moises Caicedo (joint highest-scoring midfielders).",
      "Winner: "+r.name+" (Bruno Fernandes). The ₦5,000 prize has been credited to the winner's Clubhouse wallet.",
      "All seven original picks have been preserved and reviewed. No other GW14 results have changed.",
      "Apologies for the error. — DLeague Commissioner"
    ]}));
  }},true);
  queueWhatsAppNotice(GW14_REPAIR_KEY,"GW14 PREDICTION CORRECTION",async s=>{
    const r=gw14CorrectionDetails(s);return r?["Correct answers: Bruno Fernandes / Moises Caicedo.","Winner: "+r.name+" — ₦5,000 credited.","Pre-kickoff commissioner picks reinstated. Apologies for the error.",clubhouseLink()]:[];
  });
}
async function reconcileAuditedGW14Prediction(s,event){
  if(DEMO_MODE)return;
  if(gw14CorrectionDetails(s)){queueGW14Correction();return;}
  const matches=(s.settings.predictions||[]).filter(p=>p.round===14&&p.metric==="midfielder-top"&&p.status==="settled"&&p.settledAt==="2026-12-07T12:16:42.265Z");
  const p=matches.length===1?matches[0]:null;
  if(!p||p.status!=="settled"||p.noWinner!==true||p.reconciliation)return;
  const rows=finalRoundScores(s,"fpl",14);if(!rows)return;
  const fixtures=await safeFetchJSON(FPL_BASE+"/fixtures/?event=14");
  const answers=await resolveOpenPrediction(p,rows,event,s);
  const plan=gw14RepairPlan(s,p,rows,event,fixtures,answers);
  if(!plan){console.warn("[PREDICTION] GW14 audit reconciliation preconditions not met");return;}
  const at=nowISO(),id=plan.winner.managerId;
  for(const v of plan.affected)Object.assign(v,{adminLateApproved:true,adminLateKickoffAt:plan.kickoff,adminLateReason:"Commissioner-authorized historical correction; original pre-kickoff timestamp verified",reconciliationKey:GW14_REPAIR_KEY});
  p.reconciliation={key:GW14_REPAIR_KEY,at,previousNoWinner:true,affectedCount:plan.affected.length};
  p.noWinner=false;
  p.winners=[{managerId:id,displayName:s.managers.find(m=>m.id===id)?.displayName||id,amount:5000}];
  s.ledger.push({id:generateId("ldg"),type:"prediction_win",managerId:id,competition:"fpl",round:14,predictionId:p.id,correctionKey:GW14_REPAIR_KEY,amount:5000,note:"Prediction correction: "+p.title,at});
  await persistStore();
  const persisted=notificationSnapshot();
  if(!persisted||!gw14CorrectionDetails(persisted)){console.warn("[PREDICTION] GW14 correction persistence not verified; no notice sent");return;}
  await logEvent("prediction_reconciled",{id:p.id,round:14,key:GW14_REPAIR_KEY,affectedCount:plan.affected.length,winners:[id],amount:5000});
  await queueAdminBackup("prediction-correction-"+p.id);
  queueGW14Correction();
}
async function autoAwardPresets(comp, round) {
  const s = await loadStore();
  const notificationBefore = notificationLedgerIds(s);
  if (!round || round < 1) {
    console.log(`[AutoAward] Skipping pre-season round ${round}`);
    return;
  }
  console.log(`[AutoAward] Checking presets/sponsored for ${comp} round ${round} using FPL data`);
  // Beefs auto via autoSettleBeefs using FPL picks + logic (cap/bench/pos etc per round data).
  // Sponsored/presets lightly auto if targets set.
  // Example: if there are active 'preset' sponsorships without specific beef, award top by logic.
  const activePresets = (s.sponsorships || []).filter(sp => sp.target && sp.target.startsWith('preset:') && sp.status === 'active');
  if (activePresets.length) {
    // award top overall or by simple logic to first sponsor target
    const top = s.managers.sort((a,b) => {
      const sa = getManagerScore(a.id, comp, round) || {points:0};
      const sb = getManagerScore(b.id, comp, round) || {points:0};
      return (sb.points || 0) - (sa.points || 0);
    })[0];
    if (top) {
      const pot = activePresets.reduce((sum, sp) => sum + (sp.amount || 0), 0);
      if (pot > 0) {
        s.ledger.push({ id: generateId('ldg'), type: 'preset_award', managerId: top.id, competition: comp, round, amount: Math.floor(pot * 0.9), note: `Auto preset award for round ${round}` });
        // reduce or mark settled
        activePresets.forEach(sp => sp.status = 'settled');
        await persistStore();
        queueNewLedgerNotice(s,notificationBefore,{kind:'preset',key:comp+':'+round,comp,label:'ROUND '+round+' PRESET AWARDS',audience:activePresets.map(sp=>sp.sponsorManagerId).filter(Boolean)},['preset_award']);
      }
    }
  }
}

async function createTransferRecipient(mgr) {
  if (!mgr || !mgr.payoutDetails || !PAYSTACK_SECRET) return null;
  let details;
  try {
    details = JSON.parse(mgr.payoutDetails);
  } catch (e) {
    // Fallback to old string format for backward compat
    const parts = String(mgr.payoutDetails).split(":");
    if (parts.length < 3) return null;
    details = { type: "nuban", bank_code: parts[0], account_number: parts[1], account_name: parts[2] || mgr.displayName };
  }

  const accountName = details.account_name || mgr.displayName || "DLeague Manager";

  let postDataObj;
  if (details.type === 'international') {
    postDataObj = {
      type: "international",
      name: accountName,
      account_number: details.account_number,
      bank_name: details.bank_name || "",
      bank_code: details.swift || details.bank_code || "",
      currency: (details.currency || "USD").toUpperCase(),
      country: (details.country || "US").toUpperCase()
    };
  } else {
    // local Nigerian - nuban. bank_code must be Paystack code
    // Note: OPAY uses code 999992 per Paystack (may have resolution issues for payouts in some cases)
    postDataObj = {
      type: "nuban",
      name: accountName,
      account_number: String(details.account_number || "").replace(/\s/g, ""),
      bank_code: String(details.bank_code || "").trim(),
      currency: "NGN"
    };
  }

  const postData = JSON.stringify(postDataObj);
  return new Promise((resolve) => {
    const options = {
      hostname: "api.paystack.co",
      path: "/transferrecipient",
      method: "POST",
      headers: {
        Authorization: `Bearer ${PAYSTACK_SECRET}`,
        "Content-Type": "application/json"
      }
    };
    const req = https.request(options, (res) => {
      let data = "";
      res.on("data", c => data += c);
      res.on("end", () => {
        try {
          const body = JSON.parse(data);
          if (body.status && body.data && body.data.recipient_code) {
            console.log('[Paystack] Recipient created:', body.data.recipient_code);
            resolve(body.data.recipient_code);
          } else {
            console.log('[Paystack] Recipient create response:', body);
            resolve(null);
          }
        } catch { resolve(null); }
      });
    });
    req.on("error", (err) => {
      console.log('[Paystack] Recipient error', err.message);
      resolve(null);
    });
    req.write(postData);
    req.end();
  });
}

async function initiateTransfer(managerId, amount, reason, suppliedReference) {
  if (OUTGOING_TRANSFERS_PAUSED) {
    await logEvent("transfer_paused", { managerId, amount });
    return { success: false, paused: true };
  }
  // Defense in depth: only a persisted commissioner-approved request can reach Paystack.
  const approved = (getStore().ledger || []).some(l =>
    l.managerId === managerId && l.transferReference === suppliedReference &&
    l.transferStatus === "pending" && !!l.approvedAt && l.approvedBy === ADMIN_EMAIL &&
    Number(l.bankAmount) === Number(amount)
  );
  if (!approved) {
    await logEvent("transfer_blocked_no_approval", { managerId, reference: suppliedReference || null });
    return { success: false, reason: "Commissioner approval required" };
  }
  const mgr = getManagerById(managerId);
  if (!mgr || amount <= 0 || !PAYSTACK_SECRET) {
    await logEvent("transfer_skipped", { managerId, amount });
    return { success: false };
  }
  const recipient = await createTransferRecipient(mgr);
  if (!recipient) {
    await logEvent("transfer_no_recipient", { managerId });
    return { success: false, reason: "no recipient" };
  }
  const reference = suppliedReference||`DL-PAYOUT-${Date.now()}-${managerId.slice(-6)}`;
  const postData = JSON.stringify({
    source: "balance",
    amount: Math.floor(amount * 100),
    recipient,
    reason: reason || "D League payout",
    reference
  });
  return new Promise((resolve) => {
    const options = {
      hostname: "api.paystack.co",
      path: "/transfer",
      method: "POST",
      headers: {
        Authorization: `Bearer ${PAYSTACK_SECRET}`,
        "Content-Type": "application/json"
      }
    };
    const req = https.request(options, (res) => {
      let data = "";
      res.on("data", c => data += c);
      res.on("end", () => {
        try {
          const body = JSON.parse(data);
          logEvent("transfer_initiated", { managerId, amount, reference, status: body.status });
          resolve({ success: !!body.status, data: body.data, reference, uncertain:Number(res.statusCode)>=500 });
        } catch { resolve({ success:false,uncertain:true,reference }); }
      });
    });
    req.on("error", () => resolve({ success:false,uncertain:true,reference }));
    req.setTimeout(12000,()=>req.destroy(new Error("Transfer timeout")));
    req.write(postData);
    req.end();
  });
}

// Call this after settling pots/challenges
async function payWinnersForRound(comp, round) {
  const s = await loadStore();
  const wins = s.ledger.filter(l => l.competition === comp && l.round === round && l.type === "weekly_win" && l.amount > 0);
  for (const win of wins) {
    await initiateTransfer(win.managerId, win.amount, win.note);
  }
}

// ============ SCORING & FINES (fines removed) ============

let fplSyncInFlight=null;
async function syncFPL(roundsToSync=null){
  if(fplSyncInFlight)return fplSyncInFlight;
  fplSyncInFlight=syncFPLInternal(roundsToSync).finally(()=>{fplSyncInFlight=null;});
  return fplSyncInFlight;
}
async function syncFPLInternal(roundsToSync = null) {
  const s = await loadStore();
  let current = s.settings.currentRound.fpl;

  const bootstrap = await safeFetchJSON(`${FPL_BASE}/bootstrap-static/`);
  if (!bootstrap || !bootstrap.events) {
    await logEvent("sync_fpl_failed", { reason: "bootstrap" });
    return { ok: false, error: "FPL bootstrap failed" };
  }

  // Auto-update current round from FPL for the season
  const currentEvent = bootstrap.events.find(e => e.is_current) || bootstrap.events.find(e => !e.finished);
  if (currentEvent && currentEvent.id) {
    const prevGW = s.settings.currentRound.fpl;
    s.settings.currentRound.fpl = currentEvent.id;
    // Auto-lock any active beefs for the previous GW (to prevent post-deadline joins/tricks)
    if (prevGW && prevGW < currentEvent.id) {
      (s.beefs || []).forEach(b => {
        if (['proposed', 'accepted'].includes(b.status) && !b.locked && b.joinDeadline === prevGW) {
          b.locked = true;
          b.lockedAt = nowISO();
        }
      });
    }
  }

  fplEvents=bootstrap.events;
  current=Number(s.settings.currentRound.fpl)||current;
  const eventMap = {};
  bootstrap.events.forEach(ev => { eventMap[ev.id] = ev; });
  const paid=getEligibleManagers("fpl");
  const needRecovery=bootstrap.events.filter(e=>officialFplFinal(e) && paid.length &&
    !(s.ledger||[]).some(l=>l.type==="weekly_win"&&l.competition==="fpl"&&Number(l.round)===e.id) &&
    !finalRoundScores(s,"fpl",e.id)).map(e=>e.id);
  // Recover at most two older rounds per pass; avoid unbounded sync work on free-tier.
  const rounds=roundsToSync||[...new Set([current-1,current,...needRecovery.slice(0,2)])].filter(r=>r>=1&&r<=38);
  const liveByRound=new Map();
  for(const round of rounds)liveByRound.set(round,await safeFetchJSON(FPL_BASE+"/event/"+round+"/live/"));

  const eligible = getEligibleManagers("fpl");

  // Fetch bootstrap once for player names and live expected if needed
  let playerMap = {};
  let teamMap = {};
  try {
    if (bootstrap) {
      if (bootstrap.teams) {
        bootstrap.teams.forEach(t => {
          teamMap[t.id] = { name: t.name, short: t.short_name, code: t.code };
        });
      }
      if (bootstrap.elements) {
        bootstrap.elements.forEach(el => {
          const team = teamMap[el.team] || {};
          playerMap[el.id] = {
            name: el.web_name || `${el.first_name} ${el.second_name}`.trim(),
            type: el.element_type, // 1=GK,2=DEF,3=MID,4=FWD
            team: team.short || 'UNK',
            teamColor: getTeamColor(team.code || 'DEF')
          };
        });
      }
    }
  } catch (e) {}

  const managersToSync=s.managers.filter(m=>m.fpl?.teamId);
  const syncManager=async mgr=>{
    const teamId=mgr.fpl.teamId;
    for (const r of rounds) {
      if (r > current) continue;
      const saved=getManagerScore(mgr.id,"fpl",r);
      if(officialFplFinal(eventMap[r])&&saved?.source==="official-fpl"&&saved.isFinal&&!saved.simulated&&Number.isFinite(saved.points)&&Array.isArray(saved.picks)&&saved.picks.length===15&&saved.picks.every(p=>Number.isFinite(p.points)))continue;

      const picksUrl = `${FPL_BASE}/entry/${teamId}/event/${r}/picks/`;
      const entryUrl = `${FPL_BASE}/entry/${teamId}/`;
      let points = null;
      let source = "pending";
      let isFinal = false;
      let extra = {};
      let live = null;

      try {
        const picksData = await safeFetchJSON(picksUrl);
        if (picksData) {
          const ev = eventMap[r];
          const eventFinished = officialFplFinal(ev);

          // Always fetch live data for per-player breakdown (stats, bps etc). This is cheap and used for lineup viewer.
          live = liveByRound.get(r);

          // For finished GWs: prefer entry_history.points (exact official FPL final, incl. autosubs + correct BB handling).
          // For ongoing (current): prefer our live compute from /live/ (responsive, matches what lineup viewer will sum from per-player data; avoids lag in entry_history).
          // This makes GW overview totals match the lineup viewer's computed total, and keeps live fresh without spurious bench (mult=0).
          let liveComputed = null;
          if (live && picksData.picks) {
            liveComputed = computeLivePointsFromPicks(picksData.picks, live);
          }
          if (eventFinished && picksData.entry_history && typeof picksData.entry_history.points === "number") {
            points = picksData.entry_history.points;
            source = "official-fpl";
            isFinal = true;
          } else if (liveComputed != null) {
            points = liveComputed;
            source = "live-projection";
            isFinal = false;
          } else if (picksData.entry_history && typeof picksData.entry_history.points === "number") {
            points = picksData.entry_history.points;
            source = "fpl-entry";
            isFinal = !!eventFinished;
          }

          // Build per-player points map for lineup using live data.
          // Store RAW player points here (p.points = raw). Multiplier is separate.
          // This ensures:
          // - Manager totals (when computed) correctly exclude bench (mult=0) unless Bench Boost.
          // - Lineup viewer + beefs (e.g. bench-bandit) see actual points earned by players.
          // - Final manager scores come from FPL's entry_history when available (exact match).
          let pickPoints = {};
          if (picksData.picks && live && live.elements) {
            for (const p of picksData.picks) {
              const el = live.elements.find(e => e.id === p.element);
              if (el && el.stats) {
                pickPoints[p.element] = (el.stats.total_points || 0);  // RAW
              }
            }
          } else if (DEMO_MODE && picksData.picks) {
            picksData.picks.forEach((p, i) => {
              pickPoints[p.element] = 2 + (i % 8) * 2 + Math.floor(Math.random() * 5);
            });
          }

          // Extract detailed data with names
          const capPick = picksData.picks?.find(p => p.multiplier === 2 || p.multiplier === 3);
          extra.captain = capPick ? capPick.element : null;
          extra.captainName = capPick && playerMap[capPick.element] ? playerMap[capPick.element].name : null;
          extra.activeChip = picksData.active_chip || null;
          extra.picks = (picksData.picks || []).map(p => {
            const info = playerMap[p.element] || {};
            return {
              element: p.element,
              name: info.name || 'Player #' + p.element,
              type: info.type || 0,
              team: info.team || 'UNK',
              teamColor: info.teamColor || '#4B5563',
              position: p.position,
              multiplier: p.multiplier,
              isVice: p.is_vice_captain === true,
              points: pickPoints[p.element] != null ? pickPoints[p.element] : null
            };
          });
          extra.transfers = picksData.entry_history?.event_transfers || 0;
          extra.transferCost = Math.max(0, Number(picksData.entry_history?.event_transfers_cost) || 0);
        }

        // Fallback to entry summary
        if (points === null) {
          const entry = await safeFetchJSON(entryUrl);
          if (entry && entry.current_event === r && typeof entry.summary_event_points === "number") {
            points = entry.summary_event_points;
            source = "official-fpl";
            isFinal = officialFplFinal(eventMap[r]);
          }
        }
      } catch (e) {
        // ignore per team
      }

      // Upsert score with extra FPL details
      upsertScore(s, mgr.id, "fpl", r, points, source, isFinal, extra);
    }
    // One history call covers every GW, including hits on weeks this sync does not re-fetch.
    // GW points stay as FPL's event score. The season total is FPL's total_points (hits already off).
    await reconcileFplHistory(s, mgr);
  };
  for(let i=0;i<managersToSync.length;i+=4)await Promise.all(managersToSync.slice(i,i+4).map(syncManager));

  // Compute round average from official scores
  const avg = computeRoundAverage(s, "fpl", current);
  if (avg != null) s.settings.roundAverages.fpl = avg;

  s.settings.lastSyncAt = nowISO();
  await persistStore();

  // Update the current and upcoming official FPL H2H fixtures (cached; non-destructive on error).
  try {
    const gw = Number(s.settings.currentRound.fpl) || current;
    await syncH2HFixtures(s, gw);
    if (gw < 38) await syncH2HFixtures(s, gw + 1);
    await persistStore();
  } catch (e) { console.warn('[H2H] auto-sync failed:', e.message); }

  // Sync cadence: initial on boot, /sync/run (force), periodic ~30min, + after some pay/settle triggers.
  // Live points now prioritize computeLive for !finished (responsive to FPL site during GW).
  // Finals + settle still use entry_history + bootstrap.finished guard. Reliable: no live used for payouts.

  // Finality belongs to the event, not to its position relative to currentRound.
  await autoSettleIfNeeded("fpl",bootstrap.events);

  await logEvent("sync_fpl_completed", { rounds, managers: s.managers.length });
  try { queueMonthlyWalletNotice(); } catch(e) { console.warn("[notifications] informational trigger skipped"); }
  return { ok: true };
}

// Official season total from /entry/{id}/history/. total_points already subtracts
// event_transfers_cost, which entry_history.points does not. GW rows keep the
// event score FPL shows for that week; the season total uses total_points.
async function reconcileFplHistory(s, mgr) {
  if (!s || !mgr || !mgr.fpl || !mgr.fpl.teamId) return;
  const hist = await safeFetchJSON(`${FPL_BASE}/entry/${mgr.fpl.teamId}/history/`);
  if (!hist || !Array.isArray(hist.current)) return;
  let latestTotal = null;
  for (const ev of hist.current) {
    const round = Number(ev.event);
    if (!Number.isFinite(round) || round < 1) continue;
    const cost = Math.max(0, Number(ev.event_transfers_cost) || 0);
    const existing = (s.scores || []).find(sc => sc.managerId === mgr.id && sc.competition === "fpl" && Number(sc.round) === round);
    if (existing) existing.transferCost = cost;
    if (typeof ev.total_points === "number") latestTotal = ev.total_points;
  }
  if (latestTotal != null) mgr.fplOverallPoints = latestTotal;
}

function computeLivePointsFromPicks(picks, liveData) {
  if (!picks || !liveData || !liveData.elements) return null;
  let total = 0;
  for (const pick of picks) {
    const el = liveData.elements.find(e => e.id === pick.element);
    if (!el || !el.stats) continue;
    const m = (typeof pick.multiplier === 'number' ? pick.multiplier : 1);
    let pts = (el.stats.total_points || 0) * m;
    total += pts;
  }
  return Math.round(total);
}

function getTeamColor(code) {
  const colors = {
    'ARS': '#EF0107', 'AVL': '#670E36', 'BRE': '#E30613', 'BHA': '#0057B8',
    'BUR': '#6C1D45', 'CHE': '#034694', 'CRY': '#1B458F', 'EVE': '#003399',
    'FUL': '#000000', 'LEE': '#1D428A', 'LEI': '#0033A0', 'LIV': '#C8102E',
    'MCI': '#6CABDD', 'MUN': '#DA020E', 'NEW': '#241F20', 'NOR': '#00A650',
    'SOU': '#D71920', 'TOT': '#132257', 'WAT': '#FBEE23', 'WHU': '#7A263A',
    'WOL': '#FDB913', 'DEF': '#4B5563'
  };
  return colors[code] || '#4B5563';
}

function upsertScore(store, managerId, comp, round, points, source, isFinal, extra = {}) {
  if (!Array.isArray(store.scores)) store.scores = [];
  let existing = store.scores.find(sc => sc.managerId === managerId && sc.competition === comp && sc.round === round);
  const incomingHasPoints = typeof points === "number";
  const val = incomingHasPoints ? points : null;
  const extraOk = extra && typeof extra === "object" && Object.keys(extra).length > 0;
  const incomingWeak = !incomingHasPoints || source === "pending" || source === "ucl-adapter-demo";

  if (existing) {
    const existingHasPoints = typeof existing.points === "number";
    // Periodic UCL sync used to write points:null over manual MD scores for anyone with a UCL teamId.
    if (existingHasPoints && incomingWeak && source !== "manual-admin" && source !== "official-fpl") {
      if (extraOk) {
        Object.assign(existing, extra);
        existing.updatedAt = nowISO();
      }
      return existing;
    }
    if (existing.source === "manual-admin" && source !== "manual-admin" && source !== "ucl-api") {
      return existing;
    }
    if (incomingHasPoints) existing.points = val;
    existing.source = source;
    existing.isFinal = !!isFinal;
    existing.updatedAt = nowISO();
    if (extraOk) Object.assign(existing, extra);
    return existing;
  }

  if (!incomingHasPoints && comp === "ucl") return null;

  const newData = {
    points: val,
    source,
    isFinal: !!isFinal,
    updatedAt: nowISO()
  };
  if (extraOk) Object.assign(newData, extra);
  store.scores.push({
    id: generateId("sc"),
    managerId,
    competition: comp,
    round,
    ...newData
  });
}

function computeRoundAverage(store, comp, round) {
  const scores = store.scores.filter(sc => sc.competition === comp && sc.round === round && sc.isFinal && typeof sc.points === "number");
  if (!scores.length) return null;
  const sum = scores.reduce((a, b) => a + b.points, 0);
  return Math.round(sum / scores.length);
}

function getManagerScore(managerId, comp, round) {
  const s = getStore();
  const matches = (s.scores || []).filter(sc => sc.managerId === managerId && sc.competition === comp && sc.round === round);
  if (!matches.length) return null;
  const withPts = matches.filter(sc => typeof sc.points === "number");
  const pool = withPts.length ? withPts : matches;
  const manual = pool.find(sc => sc.source === "manual-admin");
  if (manual) return manual;
  pool.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
  return pool[0];
}

async function syncUCL(roundsToSync = null) {
  // UEFA Champions League Fantasy (gaming.uefa.com) has no public FPL-style API
  // (/entry/{id}/event/{round}/picks). Player JSON feeds exist; manager MD totals do not.
  // Club-score APIs (football-data.org etc.) are not fantasy points — they are not used.
  // Production: preserve manual-admin MD scores. Optional UCL_FANTASY_API_TEMPLATE only.
  const s = await loadStore();
  if (!UCL_TEMPLATE && !DEMO_MODE) {
    await autoSettleIfNeeded("ucl");
    return { ok: true, skipped: true, reason: "no-public-ucl-fantasy-api" };
  }
  const current = s.settings.currentRound.ucl;
  const rounds = roundsToSync || [current - 1, current].filter(Boolean);

  // Simple UCL player pool for demo (real names + teams from UCL)
  const uclDemoPlayers = [
    { id: 101, name: "Mbappé", team: "PSG", pos: 4 },
    { id: 102, name: "Haaland", team: "MCI", pos: 4 },
    { id: 103, name: "Vinícius", team: "RMA", pos: 4 },
    { id: 104, name: "Kane", team: "BAY", pos: 4 },
    { id: 201, name: "Musiala", team: "BAY", pos: 3 },
    { id: 202, name: "Bellingham", team: "RMA", pos: 3 },
    { id: 203, name: "Pedri", team: "BAR", pos: 3 },
    { id: 204, name: "Valverde", team: "RMA", pos: 3 },
    { id: 301, name: "Saliba", team: "ARS", pos: 2 },
    { id: 302, name: "van Dijk", team: "LIV", pos: 2 },
    { id: 303, name: "Araújo", team: "BAR", pos: 2 },
    { id: 401, name: "Maignan", team: "MIL", pos: 1 },
    { id: 402, name: "Courtois", team: "RMA", pos: 1 }
  ];

  for (const mgr of s.managers) {
    if (!mgr.ucl || !mgr.ucl.teamId) continue;
    const teamId = mgr.ucl.teamId;

    for (const r of rounds) {
      let points = null;
      let source = "pending";
      let extra = {};

      if (UCL_TEMPLATE) {
        const url = UCL_TEMPLATE
          .replace("{teamId}", teamId)
          .replace("{round}", r);
        try {
          const data = await safeFetchJSON(url);
          if (data) {
            if (typeof data.points === "number") points = data.points;
            if (data.picks) extra.picks = data.picks;
            if (data.captain) extra.captain = data.captain;
            if (data.activeChip) extra.activeChip = data.activeChip;
            source = "ucl-api";
          }
        } catch (e) {}
      }

      if (points === null && DEMO_MODE) {
        // Generate realistic UCL squad data for demo
        const shuffled = [...uclDemoPlayers].sort(() => Math.random() - 0.5);
        const starters = shuffled.slice(0, 11);
        const bench = shuffled.slice(11, 15);

        const capPick = starters[Math.floor(Math.random() * starters.length)];

        const pickPoints = {};
        starters.forEach((p, i) => {
          pickPoints[p.id] = 3 + Math.floor(Math.random() * 12);
        });
        bench.forEach((p, i) => {
          pickPoints[p.id] = Math.floor(Math.random() * 6);
        });

        points = Object.values(pickPoints).reduce((a, b) => a + b, 0) + (Math.random() > 0.7 ? 8 : 0);

        extra = {
          captain: capPick.id,
          captainName: capPick.name,
          activeChip: Math.random() > 0.85 ? "3xC" : null,
          picks: [
            ...starters.map((p, idx) => ({
              element: p.id,
              name: p.name,
              team: p.team,
              type: p.pos,
              position: idx + 1,
              multiplier: p.id === capPick.id ? 2 : 1,
              points: pickPoints[p.id]
            })),
            ...bench.map((p, idx) => ({
              element: p.id,
              name: p.name,
              team: p.team,
              type: p.pos,
              position: idx + 12,
              multiplier: 0,
              points: pickPoints[p.id]
            }))
          ]
        };

        source = "ucl-adapter-demo";
      }

      if (points === null) continue;
      const isFinal = r < current || (r === current && source !== "pending");
      upsertScore(s, mgr.id, "ucl", r, points, source, isFinal, extra);
    }
  }

  s.settings.lastSyncAt = nowISO();
  await persistStore();
  await autoSettleIfNeeded("ucl");
  await logEvent("sync_ucl_completed", { rounds });
  return { ok: true };
}

// ============ WALLET & CALCULATIONS (fines removed) ============

function getWalletBalance(managerId) {
  const s = getStore();
  return s.ledger
    .filter(l => l.managerId === managerId)
    .reduce((sum, l) => sum + (l.amount || 0), 0);
}

async function getProjectedPayouts() {
  const s = getStore();
  updateSeasonPots(s);  // ensure derived UCL (and FPL) pots are up-to-date from current revenue
  const fplPaid = getEligibleManagers("fpl").length;
  const uclPaid = getEligibleManagers("ucl").length;

  const fplPotPerWeekBase = fplPaid * COMPETITIONS.fpl.contributionPerRound * 0.9;
  const uclDerivedPrize = uclPaid * Math.max(0, (COMPETITIONS.ucl.seasonFee || 0) - (COMPETITIONS.ucl.adminFee || 0));
  const uclExtra = Math.max(0, (s.settings.totalUclRevenue || 0) - uclDerivedPrize);
  const uclPots = deriveUclClosedPots(uclPaid, uclExtra);
  const uclPotPerMD = uclPots.mdWeek;

  // Voluntary manager boosts (add 100% to chosen pot)
  const potBoosts = s.potBoosts || [];
  const curRound = (s.settings.currentRound && s.settings.currentRound.fpl) || 1;
  const weeklyBoosts = (s.settings.weeklyBoosts && s.settings.weeklyBoosts[curRound]) || 0;
  const weeklyPot90 = Math.floor(fplPotPerWeekBase + weeklyBoosts);

  const voluntaryH2H = potBoosts.filter(b => b.target === 'h2h').reduce((sum, b) => sum + (b.amount || 0), 0);
  const voluntaryOverall = potBoosts.filter(b => b.target === 'overall').reduce((sum, b) => sum + (b.amount || 0), 0);
  const voluntaryCup = potBoosts.filter(b => b.target === 'cup').reduce((sum, b) => sum + (b.amount || 0), 0);
  const voluntaryReserve = potBoosts.filter(b => b.target === 'reserve' || b.target === 'first-ru' || b.target === 'second-ru').reduce((sum, b) => sum + (b.amount || 0), 0);

  const weeklyReserveFullSeason = fplPaid * COMPETITIONS.fpl.contributionPerRound * 0.1 * 38;
  const h2hFromExtra = fplPaid * COMPETITIONS.fpl.extraReserve;
  const extraDirectPerManager = 700;
  const extraToOverall = Math.floor(extraDirectPerManager * 0.75);
  const extraToCup = extraDirectPerManager - extraToOverall;

  const sponsored = (s.sponsorships || []).reduce((sum, sp) => sum + (sp.amount || 0), 0);
  const uclReserve = 0;
  const upcomingUCLMatches = 0;

  const overallFromWeeklyReserves = Math.floor(weeklyReserveFullSeason * 0.75) + voluntaryOverall + (fplPaid * extraToOverall);
  const cupFromWeeklyReserves = Math.floor(weeklyReserveFullSeason * 0.25) + voluntaryCup + (fplPaid * extraToCup);

  // first/second runner up pots are funded directly by 60/40 of house cuts (10% from paid beefs/sponsors) immediately on payment.
  const firstRunnerUpPot = s.settings.firstRunnerUpPot || 0;
  const secondRunnerUpPot = s.settings.secondRunnerUpPot || 0;

  const h2hTotal = h2hFromExtra + voluntaryH2H;

  const uclOverall = uclPots.first;
  const uclSecond = uclPots.second;
  const uclThird = uclPots.third;

  return {
    fpl: {
      weeklyPot90: weeklyPot90,
      h2hOverallPot: h2hTotal,
      overallWinnerPot: overallFromWeeklyReserves,
      cupWinnerPot: cupFromWeeklyReserves,
      firstRunnerUpPot: firstRunnerUpPot,
      secondRunnerUpPot: secondRunnerUpPot
    },
    ucl: {
      mdPot90: Math.floor(uclPotPerMD),
      paidManagers: uclPaid,
      phaseReserve: 0,
      upcomingMatches: upcomingUCLMatches,
      lastStatsUpdate: null,
      overallWinnerPot: uclOverall,
      secondPlacePot: uclSecond,
      thirdPlacePot: uclThird
    },
    // adminTotal hidden from regular managers
    seasonPots: {
      fplOverall: overallFromWeeklyReserves,
      fplCup: cupFromWeeklyReserves
    },
    h2hOverallPot: h2hTotal,
    note: "Pots: weekly 90%, H2H, overall 75%/cup 25% from reserves, first(60%)/second(40%) runner-up from 10% house cuts on beefs/sponsors (immediate on pay)."
  };
}

// ============ LEADERBOARDS & VIEWS ============

function buildManagerView(mgr, opts = {}) {
  const slim = !!opts.slim;
  const s = getStore();

  // Hard force for admin by email: always return canonical data (prevents "admin shows as Obed" even if the record in DB/JSON is mangled)
  if (mgr && mgr.email && mgr.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()) {
    mgr.displayName = "Bolade Oladejo";
    mgr.accessCode = ADMIN_ACCESS_CODE;
    mgr.fpl = { teamId: "", teamName: "" };
    mgr.ucl = { teamId: "", teamName: "" };
    mgr.fplClubName = "";
    mgr.payoutDetails = mgr.payoutDetails || "";
    mgr.isAdmin = true;
  }

  const fplPaid = isFullyPaidFor(mgr, "fpl");
  const uclPaid = isFullyPaidFor(mgr, "ucl");

  const currentFpl = getManagerScore(mgr.id, "fpl", s.settings.currentRound.fpl);
  const currentUcl = getManagerScore(mgr.id, "ucl", s.settings.currentRound.ucl);

  const fplRows = s.scores.filter(sc => sc.managerId === mgr.id && sc.competition === "fpl" && typeof sc.points === "number");
  const fplGross = fplRows.reduce((a, b) => a + b.points, 0);
  const fplHits = fplRows.reduce((a, b) => a + Math.max(0, Number(b.transferCost) || 0), 0);
  // Prefer FPL's own season total (hits already deducted). Fallback subtracts stored hits.
  const fplTotal = typeof mgr.fplOverallPoints === "number" ? mgr.fplOverallPoints : (fplGross - fplHits);

  const uclTotal = s.scores
    .filter(sc => sc.managerId === mgr.id && sc.competition === "ucl" && typeof sc.points === "number")
    .reduce((a, b) => a + b.points, 0);

  const wallet = getWalletBalance(mgr.id);

  const recentFpl = currentFpl || {};
  const recentUcl = currentUcl || {};
  return {
    id: mgr.id,
    displayName: mgr.displayName,
    email: mgr.email,
    fplTeam: mgr.fpl || {},
    uclTeam: mgr.ucl || {},
    fplClubName: mgr.fplClubName || '',
    uclClubName: mgr.uclClubName || '',
    fplPaid,
    uclPaid,
    currentFpl: currentFpl ? currentFpl.points : null,
    currentFplSource: currentFpl ? currentFpl.source : "pending",
    currentUcl: currentUcl ? currentUcl.points : null,
    currentUclSource: currentUcl ? currentUcl.source : "pending",
    fplTotal,
    uclTotal,
    combined: fplTotal + uclTotal,
    wallet,
    payoutDetails: mgr.payoutDetails || "",
    persona: mgr.persona || null,
    // no fines
    // Detailed FPL data for squad view
    recentCaptain: recentFpl.captain || null,
    recentCaptainName: recentFpl.captainName || null,
    recentChip: recentFpl.activeChip || null,
    recentPicks: slim ? [] : (recentFpl.picks || []),
    recentTransfers: recentFpl.transfers || 0,
    // UCL equivalent data (now wired via template or demo)
    recentUclCaptain: recentUcl.captain || null,
    recentUclCaptainName: recentUcl.captainName || null,
    recentUclChip: recentUcl.activeChip || null,
    recentUclPicks: slim ? [] : (recentUcl.picks || [])
  };
}

function getFullLeaderboard() {
  const s = getStore();
  // Never surface the commissioner/admin account in public lists (spotlight, leaderboards, selects etc.).
  // Keyed by email so it never appears even if data is temporarily mangled after restore.
  const allManagers = s.managers.filter(m => !(m.email && m.email.toLowerCase() === 'bolade.oladejo@gmail.com'))
    .map(m => buildManagerView(m, { slim: true }));

  const managers = allManagers;
  // Only show fully eligible in main tables? Show all but mark paid status. Leaderboards filter paid.
  const paidFpl = managers.filter(m => m.fplPaid).sort((a, b) => (b.fplTotal || 0) - (a.fplTotal || 0));
  const paidUcl = managers.filter(m => m.uclPaid).sort((a, b) => (b.uclTotal || 0) - (a.uclTotal || 0));
  const combined = managers.filter(m => m.fplPaid && m.uclPaid).sort((a, b) => b.combined - a.combined);

  return { all: managers, fpl: paidFpl, ucl: paidUcl, combined };
}

function getH2HForManager(managerId) {
  const s = getStore();
  return s.h2h.filter(h => h.managerA === managerId || h.managerB === managerId);
}

// ============ SAFE FETCH ============

const fplLeagueCache = new Map(); // key -> { at, data }
const FPL_LEAGUE_CACHE_MS = 5 * 60 * 1000;
let lastTimestampedBackupAt = 0;

function safeFetchJSON(url, timeoutMs = 8000, extraHeaders = null) {
  return new Promise((resolve) => {
    const headers = {
      "User-Agent": "DLeagueClubhouse/1.0 (compatible; +https://d-league-clubhouse)"
    };
    if (extraHeaders) Object.assign(headers, extraHeaders);
    const req = https.get(url, { headers }, (res) => {
      let data = "";
      res.on("data", c => data += c);
      res.on("end", () => {
        try { resolve(JSON.parse(data)); } catch { resolve(null); }
      });
    });
    req.on("error", () => resolve(null));
    req.setTimeout(timeoutMs, () => { req.destroy(); resolve(null); });
  });
}

async function fetchFplLeagueStandings(leagueId, isH2h = false) {
  if (!leagueId) return null;
  const cacheKey = `${isH2h ? 'h2h' : 'classic'}:${leagueId}`;
  const hit = fplLeagueCache.get(cacheKey);
  const fresh = hit && (Date.now() - hit.at) < FPL_LEAGUE_CACHE_MS;
  if (fresh) return hit.data;

  const doFetch = async () => {
    try {
      const path = isH2h ? "leagues-h2h" : "leagues-classic";
      const url = `${FPL_BASE}/${path}/${leagueId}/standings/`;
      const data = await safeFetchJSON(url, 4000, {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'application/json'
      });
      if (data) fplLeagueCache.set(cacheKey, { at: Date.now(), data });
      return data;
    } catch (e) {
      console.warn("[FPL League] Failed to fetch standings:", e.message);
      return hit ? hit.data : null;
    }
  };

  // Stale-while-revalidate: never block the dashboard on FPL. Serve last good payload, refresh in background.
  if (hit && hit.data) {
    doFetch().catch(() => {});
    return hit.data;
  }
  return doFetch();
}

// Store official FPL H2H fixtures separately from manual overrides. Never erase prior results.
const H2H_SUCCESS_TTL_MS = 6 * 60 * 60 * 1000;
const H2H_ERROR_TTL_MS = 30 * 60 * 1000;
const h2hSyncInFlight = new Map();

async function syncH2HFixtures(s, gameweek, force = false) {
  const leagueId = String((s.settings.leagueIds || {}).fplH2h || '').trim();
  const gw = Number(gameweek);
  if (!/^[1-9]\d*$/.test(leagueId)) return { ok: false, reason: 'H2H league ID not configured' };
  if (!Number.isInteger(gw) || gw < 1 || gw > 38) return { ok: false, reason: 'Invalid GW' };
  s.settings.h2hAutoFixtures = s.settings.h2hAutoFixtures || {};
  s.settings.h2hAutoSync = s.settings.h2hAutoSync || {};
  const key = String(gw);
  const previous = s.settings.h2hAutoSync[key];
  const now = Date.now();
  const unchangedLeague = previous && previous.leagueId === leagueId;
  const hasSaved = s.settings.h2hAutoFixtures[key] && Object.keys(s.settings.h2hAutoFixtures[key]).length;
  if (!force && unchangedLeague && previous.at && now - Date.parse(previous.at) <
    (previous.ok && hasSaved ? H2H_SUCCESS_TTL_MS : H2H_ERROR_TTL_MS)) {
    return { ...previous, cached: true };
  }
  const flightKey = leagueId + ':' + key;
  if (h2hSyncInFlight.has(flightKey)) return h2hSyncInFlight.get(flightKey);

  const task = (async () => {
    try {
      const found = await fetchH2HFixtures({
        leagueId, gameweek: gw,
        fetchJSON: url => safeFetchJSON(url, 6000, { Accept: 'application/json' })
      });
      // Do not accidentally install old-league fixtures if an admin changes league during fetch.
      if (String((s.settings.leagueIds || {}).fplH2h || '') !== leagueId) {
        return { ok: false, reason: 'League ID changed during sync' };
      }
      s.settings.h2hAutoFixtures[key] = found.fixtures;
      const status = { ok: true, at: nowISO(), leagueId, matchCount: found.matchCount, pages: found.pages };
      s.settings.h2hAutoSync[key] = status;
      return status;
    } catch (error) {
      const status = { ok: false, at: nowISO(), leagueId, reason: String(error.message || error).slice(0, 180) };
      s.settings.h2hAutoSync[key] = status;
      console.warn('[H2H] GW' + gw + ' auto-sync:', status.reason);
      return status;
    } finally {
      h2hSyncInFlight.delete(flightKey);
    }
  })();
  h2hSyncInFlight.set(flightKey, task);
  return task;
}

// H2H wiring: do NOT fetch FPL here on every page load (that was a major stall).
// Fake pairings stay cleared; the H2H box uses realLeagues.fplH2h from standings.
async function populateH2HFixtures(s) {
  s.h2h = [];
}

// ============ DEMO SEED ============

async function seedDemoData(force = false) {
  if (!DEMO_MODE && !force) return; // Never auto-seed fake managers in live/prod
  const s = await loadStore();
  if (s.managers.length > 0 && !force) return;

  // Only seed demo fakes when explicitly in DEMO_MODE (for local testing)
  const demoManagers = [
    { displayName: "Ayo Balogun", email: "ayo@dleague.ng", code: "ayo2026", fplId: "4782912", uclId: "ucl-ayo-91", club: "Ayo's Army" },
    { displayName: "Chinedu Eze", email: "chinedu@dleague.ng", code: "chi2026", fplId: "3129847", uclId: "ucl-chi-47", club: "Chinedu FC" },
    { displayName: "Amara Okoro", email: "amara@dleague.ng", code: "ama2026", fplId: "5567341", uclId: "ucl-ama-12", club: "Amara's Amazons" },
    { displayName: "Emeka Obi", email: "emeka@dleague.ng", code: "eme2026", fplId: "1982734", uclId: "ucl-eme-88", club: "Emeka Elite" },
    { displayName: "Fatima Sule", email: "fatima@dleague.ng", code: "fat2026", fplId: "6671203", uclId: "ucl-fat-55", club: "Fatima's Force" },
    { displayName: "Tunde Adebayo", email: "tunde@dleague.ng", code: "tun2026", fplId: "4458921", uclId: "ucl-tun-29", club: "Tunde Titans" },
    { displayName: "Zainab Ibrahim", email: "zainab@dleague.ng", code: "zai2026", fplId: "7783945", uclId: "ucl-zai-03", club: "Zainab Zest" },
    { displayName: "Chukwudi Nwosu", email: "chukwudi@dleague.ng", code: "chu2026", fplId: "2234765", uclId: "ucl-chu-71", club: "Chukwudi Champions" },
    { displayName: "Oluchi Nwankwo", email: "oluchi@dleague.ng", code: "olu2026", fplId: "9912345", uclId: "ucl-olu-55", club: "Oluchi Overlords" },
    { displayName: "Babajide Okafor", email: "baba@dleague.ng", code: "baba2026", fplId: "6678912", uclId: "ucl-baba-22", club: "Baba's Brigade" }
  ];

  s.managers = [];
  s.payments = [];
  s.scores = [];
  s.ledger = [];
  s.h2h = [];

  const now = nowISO();

  demoManagers.forEach((dm, idx) => {
    const id = generateId("mgr");
    const mgr = {
      id,
      displayName: dm.displayName,
      email: dm.email,
      accessCode: dm.code,
      fpl: { teamId: dm.fplId, teamName: dm.club || (dm.displayName.split(" ")[0] + " FC") },
      ucl: { teamId: dm.uclId, teamName: dm.club || (dm.displayName.split(" ")[0] + " United") },
      payoutDetails: JSON.stringify({ type: "nuban", bank_code: "058", account_number: "0001234567", account_name: dm.displayName }), // demo JSON format - real users set via form
      fplClubName: dm.club || (dm.displayName.split(" ")[0] + " FC"),
      createdAt: now
    };
    s.managers.push(mgr);

    // Seed confirmed payments for most
    const payFpl = idx % 3 !== 0; // most paid
    const payUcl = idx % 2 === 0;

    if (payFpl) {
      s.payments.push({
        id: generateId("pay"),
        managerId: id,
        competition: "fpl",
        amount: COMPETITIONS.fpl.seasonFee,
        reference: "demo_fpl_" + id,
        status: "confirmed",
        confirmedAt: now
      });
    }
    if (payUcl) {
      s.payments.push({
        id: generateId("pay"),
        managerId: id,
        competition: "ucl",
        amount: COMPETITIONS.ucl.seasonFee,
        reference: "demo_ucl_" + id,
        status: "confirmed",
        confirmedAt: now
      });
    }
  });

  // Seed scores for past + current rounds
  const curF = s.settings.currentRound.fpl;
  const curU = s.settings.currentRound.ucl;

  s.managers.forEach((m, i) => {
    // FPL scores
    for (let r = 1; r <= curF; r++) {
      const isFinal = r < curF || (r === curF && Math.random() > 0.3);
      const pts = 52 + Math.floor(Math.sin(i + r) * 18) + Math.floor((i % 3) * 4) + (r * 1);
      upsertScore(s, m.id, "fpl", r, Math.max(38, Math.min(pts, 98)), isFinal ? "official-fpl" : "live-projection", isFinal);
    }
    // UCL
    for (let r = 1; r <= curU; r++) {
      const isFinal = r < curU;
      const pts = 45 + Math.floor(Math.cos(i * 2 + r) * 14) + (r * 2);
      upsertScore(s, m.id, "ucl", r, Math.max(31, Math.min(pts, 81)), isFinal ? "ucl-adapter-demo" : "pending", isFinal);
    }
  });

  // Simulate rich recentPicks for lineup viewer (FPL style data)
  s.managers.forEach((m, i) => {
    const recentFpl = s.scores.find(sc => sc.managerId === m.id && sc.competition === "fpl" && sc.round === curF);
    if (recentFpl) {
      recentFpl.picks = [
        { element: 100 + i, name: "Salah", type: 3, team: "LIV", teamColor: "#C8102E", position: 1, multiplier: 2, points: 12 + (i%5) },
        { element: 200 + i, name: "Haaland", type: 4, team: "MCI", teamColor: "#6CABDD", position: 2, multiplier: 1, points: 8 + (i%4) },
        { element: 300 + i, name: "Saka", type: 3, team: "ARS", teamColor: "#DB0007", position: 3, multiplier: 1, points: 6 + (i%3) },
        // ... more for full demo squad
      ];
      // bench
      recentFpl.picks.push({ element: 400 + i, name: "Bench GK", type: 1, team: "TOT", teamColor: "#132257", position: 12, multiplier: 0, points: 1 });
      recentFpl.picks.push({ element: 500 + i, name: "Bench Def", type: 2, team: "CHE", teamColor: "#034694", position: 13, multiplier: 0, points: 2 + (i%2) });
    }
  });

  // No demo H2H data. If fplH2h ID set, real standings used for H2H winner. Fixtures see FPL site.

  // Cup bracket sample
  s.cup.bracket = [
    { match: "QF1", a: s.managers[0].displayName, b: s.managers[1].displayName, winner: s.managers[0].displayName },
    { match: "QF2", a: s.managers[2].displayName, b: s.managers[3].displayName, winner: null },
    { match: "QF3", a: s.managers[4].displayName, b: s.managers[5].displayName, winner: null },
    { match: "QF4", a: s.managers[6].displayName, b: s.managers[7].displayName, winner: null }
  ];

  // Challenges (expanded for demo - plenty innovative)
  s.challenges = [
    { id: generateId("ch"), title: "Most Clean Sheets GW6", status: "open", prize: 2000, entrants: 4 },
    { id: generateId("ch"), title: "Highest Scoring MD3 UCL", status: "settled", prize: 1500, entrants: 6, winner: s.managers[1].displayName },
    { id: generateId("ch"), title: "Captain Clutch - FPL GW", status: "settled", prize: 5000, entrants: 8, winner: s.managers[0].displayName },
    { id: generateId("ch"), title: "Bench Bandit", status: "open", prize: 3500, entrants: 5 },
    { id: generateId("ch"), title: "Transfer Terror", status: "settled", prize: 4000, entrants: 7, winner: s.managers[2].displayName },
    { id: generateId("ch"), title: "UCL Defensive Wall", status: "open", prize: 2500, entrants: 4 }
  ];

  // Ledger seed for payouts + auto settled awards/challenges (rich demo history)
  const top = s.managers[0];
  const second = s.managers[1];
  if (top) {
    s.ledger.push({ id: generateId("ldg"), type: "pot_win", managerId: top.id, competition: "fpl", round: 2, amount: 4500, note: "GW2 winner (90%)", at: now });
    s.ledger.push({ id: generateId("ldg"), type: "reserve", managerId: top.id, competition: "fpl", round: null, amount: 1200, note: "League reserve share", at: now });
    s.ledger.push({ id: generateId("ldg"), type: "award_win", managerId: top.id, competition: "fpl", round: curF, amount: 10000, note: "Won Captain Clutch Award - sponsored by Local Legend FC", at: now });
    s.ledger.push({ id: generateId("ldg"), type: "challenge_win", managerId: top.id, competition: "fpl", round: curF, amount: 5000, note: "Won Captain Clutch challenge", at: now });
  }
  if (second) {
    s.ledger.push({ id: generateId("ldg"), type: "award_win", managerId: second.id, competition: "fpl", round: curF, amount: 5500, note: "Won Clean Sheet King - sponsored by Defence United", at: now });
    s.ledger.push({ id: generateId("ldg"), type: "challenge_win", managerId: second.id, competition: "ucl", round: curU, amount: 4000, note: "Won UCL Goal King", at: now });
  }

  s.settings.lastSyncAt = nowISO();

  await persistStore();
  await logEvent("demo_seeded", { count: s.managers.length });
}

async function ensureAdminManager() {
  // On live (non-demo), ensure the real admin exists. NEVER wipe user data.
  const s = await loadStore();

  // In prod, do NOT purge or touch existing managers at all. Only add the admin account if missing.
  // This ensures paid managers and their data (including FPL ID, payments) are never removed on deploys or updates.
  // Real managers stay forever.

  const existing = s.managers.find(m => m.email && m.email.toLowerCase() === ADMIN_EMAIL.toLowerCase());
  if (existing) {
    // ALWAYS ensure admin has NO team / club. Admin is only commissioner, not a competing manager.
    // Also force canonical displayName in case previous bad data/restore set it to something else (e.g. "Obed").
    let changed = false;
    if (existing.displayName !== "Bolade Oladejo") { existing.displayName = "Bolade Oladejo"; changed = true; }
    if (existing.fplClubName) { existing.fplClubName = ""; changed = true; }
    if (existing.fpl && (existing.fpl.teamId || existing.fpl.teamName)) { existing.fpl = { teamId: "", teamName: "" }; changed = true; }
    if (existing.ucl && (existing.ucl.teamId || existing.ucl.teamName)) { existing.ucl = { teamId: "", teamName: "" }; changed = true; }
    if (existing.accessCode !== ADMIN_ACCESS_CODE) { existing.accessCode = ADMIN_ACCESS_CODE; changed = true; }
    if (!existing.isAdmin) { existing.isAdmin = true; changed = true; }
    if (changed) await persistStore();
    return;
  }

  // Create the real admin manager ONLY if missing. Never resets existing users.
  const id = generateId("mgr");
  const now = nowISO();
  const adminMgr = {
    id,
    displayName: "Bolade Oladejo",
    email: ADMIN_EMAIL,
    accessCode: ADMIN_ACCESS_CODE,
    fpl: { teamId: "", teamName: "" },
    ucl: { teamId: "", teamName: "" },
    payoutDetails: "",
    fplClubName: "",  // Admin has no team/club unless they explicitly register as a competing manager using this email
    createdAt: now,
    isAdmin: true
  };
  s.managers.push(adminMgr);
  await persistStore();
  await logEvent("admin_bootstrapped", { email: ADMIN_EMAIL });
  console.log(`✅ Admin account ready: ${ADMIN_EMAIL}`);
}



async function recoverOrphanedPaidManagers() {
  const s = getStore();
  let changed = false;

  // Never re-create demo data (@dleague.ng or old demo patterns)
  const looksLikeDemo = (idOrEmail) => {
    if (!idOrEmail) return false;
    const str = String(idOrEmail);
    return str.includes("@dleague.ng") || str.includes("recovered-") || str.includes("demo_");
  };

  const confirmed = (s.payments || []).filter(p => p.status === "confirmed" && !looksLikeDemo(p.managerId));

  const existing = new Set(s.managers.map(m => m.id));
  const realPaidIds = [...new Set(confirmed.map(p => p.managerId))].filter(id => !looksLikeDemo(id));

  // Load best + sidecar for possible full profile hydration (permanent fix for lost names/codes on bad loads)
  const best = findBestBackupData();
  const bestMgrs = best && Array.isArray(best.managers) ? best.managers : [];
  let sideMgrs = [];
  try {
    const p = path.join(DATA_DIR, 'current-state.json');
    if (fsSync.existsSync(p)) {
      const sdata = JSON.parse(fsSync.readFileSync(p, 'utf8'));
      sideMgrs = Array.isArray(sdata.managers) ? sdata.managers : [];
    }
  } catch {}
  const hydrateSources = [...bestMgrs, ...sideMgrs];

  const recovered = [];
  const tomb = deletedManagerSets(s);
  for (const mid of realPaidIds) {
    if (tomb.ids.has(mid)) continue;
    if (!existing.has(mid)) {
      // Try to recover FULL original profile from best/sidecar if the id exists there
      const fromHydrate = hydrateSources.find(m => m.id === mid);
      if (fromHydrate && isTombstonedManager(fromHydrate, tomb)) continue;
      const short = mid.slice(-6);
      const stub = fromHydrate ? {
        id: mid,
        displayName: fromHydrate.displayName || `Paid Manager ${short}`,
        email: fromHydrate.email || `paid-${short}@d-league.local`,
        accessCode: fromHydrate.accessCode || `PAID-${short.toUpperCase()}`,
        fpl: fromHydrate.fpl || { teamId: "", teamName: "" },
        ucl: fromHydrate.ucl || { teamId: "", teamName: "" },
        payoutDetails: fromHydrate.payoutDetails || "",
        fplClubName: fromHydrate.fplClubName || "",
        createdAt: fromHydrate.createdAt || nowISO(),
        _recoveredFromPayments: true,
        _hydratedFromBackup: true
      } : {
        id: mid,
        displayName: `Paid Manager ${short}`,
        email: `paid-${short}@d-league.local`,
        accessCode: `PAID-${short.toUpperCase()}`,
        fpl: { teamId: "", teamName: "" },
        ucl: { teamId: "", teamName: "" },
        payoutDetails: "",
        fplClubName: "",
        createdAt: nowISO(),
        _recoveredFromPayments: true
      };
      s.managers.push(stub);
      existing.add(mid);
      recovered.push({ id: mid, email: stub.email, code: stub.accessCode, hydrated: !!fromHydrate });
      await logEvent("manager_recovered_from_orphan_payments", { managerId: mid, tempEmail: stub.email, hydrated: !!fromHydrate });
      changed = true;
    }
  }

  if (recovered.length > 0 || changed) {
    await persistStore();
    if (recovered.length > 0) {
      console.log("🚨 Recovered real paid managers (demo data explicitly ignored):");
      recovered.forEach(r => console.log("   ", r.id, r.hydrated ? "(full details from backup)" : "(stub)"));
    }
  }
  return recovered;
}

// Expose for scripts
exports.seedDemoIfNeeded = seedDemoData;

// ============ ROUTES ============

app.get('/api/recovery/status', (req, res) => {
  const s = getStore();
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    recoveryRequired: false,
    ephemeralRecoveryEnabled: false,
    counts: snapshotCounts(s)
  });
});

app.get("/health", (req, res) => {
  // FAST health check for Render deploy readiness and uptime pings.
  // Full self-heal + atomic writes happen on boot and via explicit admin actions.
  // This prevents slow health checks from delaying deploys (yellow/green status).
  lastHealthPing = nowISO();
  healthPingCount++;
  res.json({ 
    status: "ok", 
    time: nowISO(),
    pingReceived: true,
    healthPingCount
  });
  // Optional: schedule light heal in background for free tier wake-ups (non-blocking)
  setImmediate(() => {
    // light background tasks if needed; avoid heavy loadStore here
  });
});

app.get("/api/config", (req, res) => {
  res.json({
    demoMode: DEMO_MODE,
    paystackPublicKey: DEMO_MODE ? "pk_test_demo" : PAYSTACK_PUBLIC,
    callbackUrl: PAYSTACK_CALLBACK,
    predictionsDisabled: PREDICTIONS_DISABLED,
    outgoingTransfersDisabled: OUTGOING_TRANSFERS_PAUSED,
    newRegistrationsPaused: NEW_REGISTRATIONS_PAUSED,
    competitions: COMPETITIONS,
    liveProjectionTemplate: !!LIVE_FPL_TEMPLATE,
    uclAdapterTemplate: !!UCL_TEMPLATE
  });
});

// Bounded login retry protection without changing email + access-code login.
const loginAttempts = new Map();
app.post("/api/auth/login", async (req, res) => {
  const {email,code,otp}=req.body||{};
  const key=String(email||"").trim().toLowerCase().slice(0,254);
  if(!key||key.length<3)return res.status(400).json({error:"Enter your registered email."});
  const admin=key===ADMIN_EMAIL.toLowerCase()&&!DEMO_MODE;
  const prior=loginAttempts.get(key), now=Date.now();
  if(prior&&prior.until>now&&prior.count>=10){
    if(admin)commissionerAudit(req,"commissioner_login_rate_limited");
    res.set("Retry-After",String(Math.ceil((prior.until-now)/1000)));
    return res.status(429).json({error:"Too many login attempts. Try again shortly or contact the commissioner."});
  }
  const fail=()=> {
    const rec=prior&&prior.until>now?prior:{count:0,until:now+5*60*1000};
    rec.count++;
    loginAttempts.set(key,rec);
    if(loginAttempts.size>5000){
      for(const [k,v] of loginAttempts)if(v.until<=now)loginAttempts.delete(k);
      for(const k of loginAttempts.keys()){
        if(loginAttempts.size<=5000)break;
        if(k!==ADMIN_EMAIL.toLowerCase())loginAttempts.delete(k);
      }
    }
    if(admin)commissionerAudit(req,"commissioner_login_failed");
    return res.status(401).json({error:"Email, access code or authenticator code not recognized."});
  };
  const s=await loadStore();
  const mgr=s.managers.find(m=>String(m.email||"").toLowerCase()===key);
  if(!mgr||!equalText(admin?ADMIN_ACCESS_CODE:mgr.accessCode,code)||!code)return fail();
  if(admin){
    if(!ADMIN_SESSION_KEY){commissionerAudit(req,"commissioner_mfa_unconfigured");return res.status(503).json({error:"Commissioner authenticator setup required. Contact the service owner."});}
    if(!otp)return res.json({mfaRequired:true});
    const last=Math.max(lastCommissionerTotpStep,Number(s.settings?.adminTotpLastStep??-1));
    const step=matchingStep(ADMIN_TOTP_KEY,otp,last);
    if(step===null)return fail();
    lastCommissionerTotpStep=step;
    s.settings.adminTotpLastStep=step;
    await persistStore();
    commissionerAudit(req,"commissioner_login_success");
  }
  loginAttempts.delete(key);
  const token=signToken({managerId:mgr.id,iat:Date.now()});
  const view=buildManagerView(mgr);
  return res.json({token,manager:view,message:"Welcome to the D League Clubhouse"});
});

app.post("/api/join-request", async (req, res) => {
  if (NEW_REGISTRATIONS_PAUSED && !DEMO_MODE) {
    return res.status(423).json({ error: "New DLeague registrations are temporarily paused. Existing managers can still sign in." });
  }
  if (DEMO_MODE) await seedDemoData();
  const { name, email, fplClubName, fplId, fplLeagueJoined, message } = req.body || {};
  if (!name || !email || !fplClubName) return res.status(400).json({ error: "Name, email and FPL club name required (to confirm league join)" });

  const lowerEmail = email.toLowerCase();

  // Protect admin account - never allow self-request for admin email
  if (lowerEmail === ADMIN_EMAIL.toLowerCase()) {
    return res.status(403).json({ error: "Admin accounts cannot be created via self-request." });
  }

  const s = await loadStore();

  if (!DEMO_MODE) {
    const locked = s.settings.leagueLocked || { fpl: false, ucl: false };
    const isFplRequest = !!fplId;
    if (isFplRequest && locked.fpl) {
      return res.status(403).json({ error: "FPL is locked from GW1. No new managers can join." });
    }
  }

  const existing = s.managers.find(m => m.email && m.email.toLowerCase() === lowerEmail);
  if (existing) {
    // Guard: do not allow request or leak code for existing emails
    return res.status(409).json({ 
      ok: false, 
      error: "An account with this email already exists. Use your access code to login (check your email or previous messages)." 
    });
  }

  // Self-serve new account only
  // Support client-generated code for instant UX (use provided if sent)
  const providedCode = req.body.accessCode;
  const short = email.split('@')[0].toLowerCase().replace(/[^a-z0-9]/g, '').slice(0,6);
  const accessCode = providedCode || `${short.toUpperCase()}-${Math.floor(1000 + Math.random()*9000)}`;
  const mgr = {
    id: generateId("mgr"),
    displayName: name,
    email,
    accessCode,
    fpl: { teamId: fplId || '', teamName: fplClubName },
    ucl: { teamId: '', teamName: '' },
    fplClubName,
    selfRegistered: true,
    teamIdMissing: !fplId,
    createdAt: nowISO()
  };
  s.managers.push(mgr);
  await persistStore();
  try { writeAtomicCollection('managers', s.managers); } catch {}

  await logEvent("join_request", { name, email, fplClubName, fplId: fplId || '', fplLeagueJoined: !!fplLeagueJoined, message, accessCode, selfRegistered: true });
  await notifyAdminOfJoinRequest({ name, email, fplClubName, fplId: fplId || '', accessCode });

  res.json({ 
    ok: true, 
    message: `Success! Your access code is: ${accessCode}. Save it now.`,
    accessCode,
    teamIdMissing: !fplId
  });
});

// Admin endpoint to add a new manager (protected with SYNC_TOKEN as X-Admin-Token for simplicity)
app.post("/api/admin/add-manager", async (req, res) => {
  if (!DEMO_MODE) {
    const adminTok = req.headers['x-admin-token'] || req.headers['x-sync-token'] || req.query.token;
    let allowed = !!(SYNC_TOKEN && adminTok === SYNC_TOKEN);
    if (!allowed) {
      const bearer = req.headers.authorization?.replace("Bearer ", "") || req.query.token;
      if (bearer) {
        const decoded = verifyToken(bearer);
        if (decoded && decoded.managerId) {
          const mgr = getManagerById(decoded.managerId);
          if (mgr && mgr.email && mgr.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()) {
            allowed = true;
          }
        }
      }
    }
    if (!allowed) {
      return res.status(401).json({ error: "Unauthorized" });
    }
  }
  const { name, email, accessCode, fplId, uclId, fplClubName, uclClubName } = req.body || {};
  if (!email) return res.status(400).json({ error: "email required" });

  const s = await loadStore();

  const deletedEmails = new Set((s.settings?.deletedManagerEmails || []).map(e => String(e).toLowerCase()));
  if (deletedEmails.has(String(email).toLowerCase())) {
    return res.status(403).json({ error: "This address cannot be restored through manager creation." });
  }
  const existing = s.managers.find(m => m.email.toLowerCase() === email.toLowerCase());

  // Separate locks for FPL/UCL so admin can control joins independently.
  if (!DEMO_MODE) {
    const addingFpl = !!fplId;
    const addingUcl = !!uclId;
    if (addingFpl && s.settings.leagueLocked?.fpl) {
      return res.status(403).json({ error: "FPL is locked by admin. No new FPL managers can join." });
    }
    if (addingUcl && s.settings.leagueLocked?.ucl) {
      return res.status(403).json({ error: "UCL is locked by admin. No new UCL managers can join." });
    }
  }

  if (existing) {
    // Authorized admin call (auth passed above): allow updating details of already registered manager.
    // This protects existing paid/registered users (no duplicate error) while letting commissioner fix FPL ID, name, code, club etc. even after season live.
    if (name) existing.displayName = name;
    if (email) existing.email = email;
    if (accessCode) existing.accessCode = accessCode;
    if (fplId) existing.fpl = { teamId: fplId, teamName: fplClubName || existing.fpl?.teamName || '' };
    if (uclId) existing.ucl = { teamId: uclId, teamName: uclClubName || fplClubName || existing.ucl?.teamName || '' };
    if (fplClubName) existing.fplClubName = fplClubName;
    if (uclClubName) existing.uclClubName = uclClubName;
    await persistStore();
    try {
      const fresh = await loadStore();
      const statePath = path.join(DATA_DIR, 'current-state.json');
      const tmpPath = statePath + '.tmp';
      fsSync.writeFileSync(tmpPath, JSON.stringify(fresh, null, 2));
      fsSync.renameSync(tmpPath, statePath);
      console.log(`[add-manager-update] Updated ${email}. Sidecar now has ${(fresh.managers || []).length} managers`);
    } catch (e) { console.warn("extra sidecar on update failed", e.message); }
    await logEvent("manager_updated_by_admin", { id: existing.id, email, name, fplClubName, fplId });
    return res.json({ ok: true, manager: { id: existing.id, displayName: name, email, accessCode }, message: "Existing manager updated (details refreshed, paid status and history untouched)." });
  }

  // New manager - create only if not locked (lock check above)
  const id = generateId("mgr");
  const mgr = {
    id,
    displayName: name,
    email,
    accessCode,
    fpl: { teamId: fplId || `test-${id.slice(-6)}`, teamName: fplClubName || `${name} FC` },
    ucl: { teamId: uclId || `ucl-${id.slice(-6)}`, teamName: uclClubName || fplClubName || `${name} United` },
    payoutDetails: "",  // manager must set via Update Bank Details for Paystack auto transfers
    fplClubName: fplClubName || `${name} FC`,
    uclClubName: uclClubName || `${name} United`,
    createdAt: nowISO()
  };
  s.managers.push(mgr);
  if (email) {
    const em = String(email).toLowerCase();
    s.settings.deletedManagerEmails = (s.settings.deletedManagerEmails || []).filter(e => String(e).toLowerCase() !== em);
  }
  await persistStore();
  // Extra belt-and-suspenders for Render: re-load and force a sidecar write so the new manager is definitely in the durable snapshot
  try {
    const fresh = await loadStore();
    if (!fresh.managers.find(m => m.email && m.email.toLowerCase() === email.toLowerCase())) {
      console.warn("[add-manager] New manager not visible after persist — forcing extra sidecar write");
    }
    // Explicitly write sidecar again with current state
    const statePath = path.join(DATA_DIR, 'current-state.json');
    const tmpPath = statePath + '.tmp';
    fsSync.writeFileSync(tmpPath, JSON.stringify(fresh || s, null, 2));
    fsSync.renameSync(tmpPath, statePath);
    console.log(`[add-manager] Manager ${email} added. Current managers in sidecar after force: ${(fresh.managers || []).length}`);
  } catch (e) {
    console.warn("[add-manager] extra sidecar force failed", e.message);
  }
  await logEvent("manager_added", { email, name, fplClubName, by: "admin", accessCode });

  // Auto-send access code email if SMTP is configured
  if (mailer) {
    try {
      await mailer.sendMail({
        from: process.env.FROM_EMAIL || ADMIN_EMAIL,
        to: email,
        subject: "D League Clubhouse - Welcome! Your Access Code",
        text: `Hi ${name},\n\nYour join request has been approved.\n\nLogin with:\nEmail: ${email}\nAccess Code: ${accessCode}\n\nFPL Club: ${fplClubName || ''}\n\nWelcome to the D League Clubhouse!\n\n${simulationPromoText()}`
      });
    } catch (e) {
      console.error("Failed to send access code email:", e.message);
    }
  }

  res.json({ ok: true, manager: { id, displayName: name, email, accessCode }, message: "Manager added. Share the accessCode with them." });
});

// Admin delete a manager (use with extreme caution before/during season - historical data in ledger, payments, beefs, events is preserved for audit and pots).
app.post("/api/admin/delete-manager", async (req, res) => {
  if (!DEMO_MODE) {
    const adminTok = req.headers['x-admin-token'] || req.headers['x-sync-token'] || req.query.token;
    let allowed = !!(SYNC_TOKEN && adminTok === SYNC_TOKEN);
    if (!allowed) {
      const bearer = req.headers.authorization?.replace("Bearer ", "") || req.query.token;
      if (bearer) {
        const decoded = verifyToken(bearer);
        if (decoded && decoded.managerId) {
          const mgr = getManagerById(decoded.managerId);
          if (mgr && mgr.email && mgr.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()) {
            allowed = true;
          }
        }
      }
    }
    if (!allowed) return res.status(401).json({ error: "Unauthorized" });
  }
  const { managerId, email } = req.body || {};
  const s = await loadStore();
  let idx = -1;
  if (managerId) idx = s.managers.findIndex(m => m.id === managerId);
  if (idx < 0 && email) idx = s.managers.findIndex(m => m.email && m.email.toLowerCase() === email.toLowerCase());
  if (idx < 0) return res.status(404).json({ error: "Manager not found" });
  const toDel = s.managers[idx];
  if (toDel.email && toDel.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()) {
    return res.status(400).json({ error: "Cannot delete the admin commissioner account" });
  }
  try {
    s.managers.splice(idx, 1);
    s.settings.deletedManagerIds = Array.from(new Set([...(s.settings.deletedManagerIds || []), toDel.id].filter(Boolean)));
    if (toDel.email) {
      s.settings.deletedManagerEmails = Array.from(new Set([
        ...(s.settings.deletedManagerEmails || []).map(e => String(e).toLowerCase()),
        String(toDel.email).toLowerCase()
      ].filter(Boolean)));
    }
    applyDeletedManagerFilter(s);
    writeAtomicCollection('managers', s.managers);
    writeAtomicCollection('settings', s.settings);
    await persistStore();
    await logEvent("manager_deleted_by_admin", { id: toDel.id, email: toDel.email, displayName: toDel.displayName, expunged: true });
    res.json({ ok: true, message: `Expunged ${toDel.displayName}. They will not come back from backups or paid-recovery.`, deleted: toDel.id });
  } catch (e) {
    console.error("delete-manager failed", e);
    return res.status(500).json({ error: "Failed to delete manager: " + (e.message || e) });
  }
});

// Restore / reclaim a paid manager record by its original ID (from payments).
// This fixes lost names/emails/codes for people who already paid. Does NOT touch payment records.
app.post("/api/admin/restore-paid-manager", async (req, res) => {
  if (!DEMO_MODE) {
    const adminTok = req.headers['x-admin-token'] || req.headers['x-sync-token'] || req.query.token;
    let allowed = !!(SYNC_TOKEN && adminTok === SYNC_TOKEN);
    if (!allowed) {
      const bearer = req.headers.authorization?.replace("Bearer ", "") || req.query.token;
      if (bearer) {
        const decoded = verifyToken(bearer);
        if (decoded && decoded.managerId) {
          const mgr = getManagerById(decoded.managerId);
          if (mgr && mgr.email && mgr.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()) {
            allowed = true;
          }
        }
      }
    }
    if (!allowed) return res.status(401).json({ error: "Unauthorized" });
  }

  const { managerId, name, email, accessCode, fplClubName, fplId, uclId } = req.body || {};
  if (!managerId || !name || !email || !accessCode) {
    return res.status(400).json({ error: "managerId, name, email, accessCode required to reclaim a paid record" });
  }

  const s = await loadStore();
  let mgr = s.managers.find(m => m.id === managerId);
  const wasRecovered = !!(mgr && mgr._recoveredFromPayments);

  if (!mgr) {
    // Create fresh attached to the payment ID
    mgr = {
      id: managerId,
      displayName: name,
      email,
      accessCode,
      fpl: { teamId: fplId || "", teamName: fplClubName || "" },
      ucl: { teamId: uclId || "", teamName: fplClubName || "" },
      payoutDetails: "",
      fplClubName: fplClubName || name,
      createdAt: nowISO(),
      _restored: true
    };
    s.managers.push(mgr);
  } else {
    // Update in place - keep the ID so payments, scores, ledger stay linked
    mgr.displayName = name;
    mgr.email = email;
    mgr.accessCode = accessCode;
    if (fplClubName) mgr.fplClubName = fplClubName;
    if (fplId) mgr.fpl = { teamId: fplId, teamName: fplClubName || mgr.fpl?.teamName || "" };
    if (uclId) mgr.ucl = { teamId: uclId, teamName: fplClubName || mgr.ucl?.teamName || "" };
    delete mgr._recoveredFromPayments;
    mgr._restored = true;
    mgr.restoredAt = nowISO();
  }

  await persistStore();
  await logEvent("paid_manager_restored", { managerId, name, email, byAdmin: true, wasRecovered });

  const view = buildManagerView(mgr);
  res.json({
    ok: true,
    manager: view,
    message: `Paid manager ${managerId} restored/updated. They can now login with the new email + code. Paid status preserved from payment records.`
  });
});

// Admin manual mark as paid for a league (FPL or UCL). Use when a payment happened during updates.
// Creates a confirmed payment record so paid status, pots, eligibility etc all reflect it.
app.post("/api/admin/mark-paid", async (req, res) => {
  if (!DEMO_MODE) {
    const adminTok = req.headers['x-admin-token'] || req.headers['x-sync-token'] || req.query.token;
    let allowed = !!(SYNC_TOKEN && adminTok === SYNC_TOKEN);
    if (!allowed) {
      const bearer = req.headers.authorization?.replace("Bearer ", "") || req.query.token;
      if (bearer) {
        const decoded = verifyToken(bearer);
        if (decoded && decoded.managerId) {
          const mgr = getManagerById(decoded.managerId);
          if (mgr && mgr.email && mgr.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()) {
            allowed = true;
          }
        }
      }
    }
    if (!allowed) return res.status(401).json({ error: "Unauthorized" });
  }

  const { managerId, email, competition, amount } = req.body || {};
  if (!managerId && !email) return res.status(400).json({ error: "managerId or email required" });
  if (!['fpl', 'ucl'].includes(competition)) return res.status(400).json({ error: "competition must be 'fpl' or 'ucl'" });

  const s = await loadStore();
  let mgr = null;
  if (managerId) mgr = s.managers.find(m => m.id === managerId);
  if (!mgr && email) mgr = s.managers.find(m => m.email && m.email.toLowerCase() === email.toLowerCase());
  if (!mgr) return res.status(404).json({ error: "Manager not found" });

  // avoid duplicate
  const already = s.payments.find(p => p.managerId === mgr.id && p.competition === competition && p.status === "confirmed");
  if (already) {
    return res.json({ ok: true, message: "Already marked paid for " + competition, manager: buildManagerView(mgr) });
  }

  const ref = `MANUAL-${competition.toUpperCase()}-${Date.now()}-${mgr.id.slice(-6)}`;
  const amt = Number(amount) || (competition === 'fpl' ? 30000 : 15000);

  s.payments.push({
    id: generateId("pay"),
    managerId: mgr.id,
    competition,
    amount: amt,
    reference: ref,
    status: "confirmed",
    confirmedAt: nowISO(),
    paystackData: { manual: true, restoredByAdmin: true }
  });

  // update revenue tracking and pots (same as confirmPayment side effects)
  const compDef = COMPETITIONS[competition];
  const houseFee = compDef ? (compDef.adminFee || 0) : 0;
  const revKey = `total${competition.charAt(0).toUpperCase() + competition.slice(1)}Revenue`;
  const houseKey = `house${competition.charAt(0).toUpperCase() + competition.slice(1)}Admin`;
  s.settings[revKey] = (s.settings[revKey] || 0) + Math.max(0, amt - houseFee);
  s.settings[houseKey] = (s.settings[houseKey] || 0) + Math.min(amt, houseFee);

  if (competition === 'fpl') {
    s.settings.h2hOverallPot = (s.settings.h2hOverallPot || 0) + 1500; // current allocation model
  }
  if (competition === 'ucl') {
    // Pre-alloc on manual mark-paid too (so pots for 2nd/3rd visible immediately without settle)
    s.settings.uclSecondPlacePot = (s.settings.uclSecondPlacePot || 0) + 600;
    s.settings.uclThirdPlacePot = (s.settings.uclThirdPlacePot || 0) + 400;
  }

  updateSeasonPots(s);  // ensure UCL overall pot (20%) and other derived pots update immediately

  await persistStore();
  await logEvent("manual_mark_paid", { managerId: mgr.id, competition, amount: amt, byAdmin: true });

  const view = buildManagerView(mgr);
  res.json({ ok: true, manager: view, message: `Marked ${mgr.displayName} paid for ${competition.toUpperCase()}. Pots and eligibility will reflect it.` });
});

// PERMANENT RECOVERY endpoint: force the server to load from the best backup (highest manager count) and persist it.
// Call with admin auth (x-admin-token = SYNC_TOKEN or logged-in admin bearer). Safe to call on seeing 0 managers.
app.post("/api/admin/restore-from-best-backup", async (req, res) => {
  if (!DEMO_MODE) {
    const adminTok = req.headers['x-admin-token'] || req.headers['x-sync-token'] || req.query.token;
    let allowed = !!(SYNC_TOKEN && adminTok === SYNC_TOKEN);
    if (!allowed) {
      const bearer = req.headers.authorization?.replace("Bearer ", "") || req.query.token;
      if (bearer) {
        const decoded = verifyToken(bearer);
        if (decoded && decoded.managerId) {
          const mgr = getManagerById(decoded.managerId);
          if (mgr && mgr.email && mgr.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()) {
            allowed = true;
          }
        }
      }
    }
    if (!allowed) return res.status(401).json({ error: "Unauthorized" });
  }

  const best = findBestBackupData();
  if (!best || !(best.managers || []).length) {
    return res.status(404).json({ error: "No best backup with managers found on disk" });
  }

  const before = (getStore().managers || []).length;
  storeCache = best;

  // Write full atomics + sidecar for strong post-restore durability
  writeAtomicSidecar(best);
  writeAtomicCollection('managers', best.managers || []);
  writeAtomicCollection('payments', best.payments || []);
  writeAtomicCollection('ledger', best.ledger || []);
  writeAtomicCollection('beefs', best.beefs || []);
  writeAtomicCollection('sponsorships', best.sponsorships || []);
  writeAtomicCollection('challenges', best.challenges || []);
  writeAtomicCollection('scores', best.scores || []);
  writeAtomicCollection('h2h', best.h2h || []);
  writeAtomicCollection('events', best.events || []);
  if (best.cup) writeAtomicCollection('cup', best.cup);
  if (best.settings) writeAtomicCollection('settings', best.settings);

  // Run reconstruction in case best backup has payments but incomplete beefs
  try { reconstructBeefsFromPayments(storeCache); } catch (e) {}
  writeAtomicCollection('beefs', storeCache.beefs || []);

  // Also sanitize admin here, in case the best backup had mangled admin record
  try {
    let adminIdx = (storeCache.managers || []).findIndex(m => m.email && m.email.toLowerCase() === ADMIN_EMAIL.toLowerCase());
    if (adminIdx >= 0) {
      const a = storeCache.managers[adminIdx];
      a.displayName = "Bolade Oladejo";
      a.accessCode = ADMIN_ACCESS_CODE;
      a.fpl = { teamId: "", teamName: "" };
      a.ucl = { teamId: "", teamName: "" };
      a.fplClubName = "";
      a.payoutDetails = a.payoutDetails || "";
      a.isAdmin = true;
    }
  } catch (e) {}

  await persistStore();

  // Force admin heal after restore (in case the best backup had bad admin data)
  await ensureAdminManager();

  const after = (getStore().managers || []).length;

  await logEvent("forced_restore_from_best_backup", { before, after, source: "admin" });
  console.log(`[RECOVERY] Admin forced restore from best backup: ${before} -> ${after} managers`);

  res.json({
    ok: true,
    before,
    after,
    message: `Restored from best backup on disk. Managers: ${before} -> ${after}. Full data (managers/ledger/beefs/awards/scores/etc) promoted.`
  });
});

// Restore from a previous full export JSON (the one you downloaded before bad deploy).
// POST body: { "data": <paste the full exported JSON here> }
// Auth same as other admin.
app.post("/api/admin/restore-from-export", async (req, res) => {
  // Defense in depth: do not rely on a manager session or accept a URL token.
  if (!validRestoreToken(req)) {
    return res.status(403).json({ error: 'Valid private EXPORT_TOKEN required for restore' });
  }
  try {
  const { data: rawData } = req.body || {};
  const existing = getStore();
  // Preserve tombstones created after the offsite backup (including accounts
  // deleted on the short-lived instance following an ephemeral restart).
  // Deep-copy the uploaded snapshot; never mutate the caller's original input.
  const data = rawData && typeof rawData === "object" && !Array.isArray(rawData)
    ? JSON.parse(JSON.stringify(rawData)) : rawData;
  if (data?.settings && typeof data.settings === "object" && !Array.isArray(data.settings)) {
    unionDeletedTombstones(data.settings, existing.settings);
    applyDeletedManagerFilter(data);
  }
  let incomingCounts;
  try {
    incomingCounts = validateSnapshot(data, existing);
    console.info("[restore] Validated backup counts", incomingCounts);
  } catch (err) {
    console.warn("[restore] Backup validation rejected");
    return res.status(400).json({ error: String(err.message || err) });
  }

  const before = (existing.managers || []).length;

  // Safety: if the export JSON has no beefs (e.g. old snapshot) but we currently have paid beefs,
  // preserve them + their paidBy so we don't lose data during restore (especially after 502s or partial writes).
  const previousBeefs = (getStore().beefs || []).slice();
  const previousPayments = (getStore().payments || []).slice();

  // Promote this as the new truth - write rich atomics for best recovery on next boots.
  // To avoid Bad Gateway / timeout on large restores (Render free), we write critical collections sync.
  // Non-critical (sponsorships, challenges, etc.) will be reconstructed on next loadStore.
  writeAtomicSidecar(data);
  writeAtomicCollection('managers', data.managers || []);
  writeAtomicCollection('payments', data.payments || []);
  writeAtomicCollection('ledger', data.ledger || []);
  writeAtomicCollection('beefs', data.beefs || []);
  writeAtomicCollection('scores', data.scores || []);
  writeAtomicCollection('events', data.events || []);
  if (data.settings) writeAtomicCollection('settings', data.settings);
  if (data.cup) writeAtomicCollection('cup', data.cup);

  // Defer the rest to not block the response and cause 502
  setTimeout(() => {
    try {
      writeAtomicCollection('sponsorships', data.sponsorships || []);
      writeAtomicCollection('challenges', data.challenges || []);
      writeAtomicCollection('potBoosts', data.potBoosts || []);
      writeAtomicCollection('complaints', data.complaints || []);
      writeAtomicCollection('h2h', data.h2h || []);
    } catch (e) {}
  }, 10);

  storeCache = data;
  if ((!Array.isArray(storeCache.beefs) || storeCache.beefs.length === 0) && previousBeefs.length > 0) {
    console.warn('[restore] Export had no beefs but server had some — preserving previous beefs to avoid data loss from old export or partial restore');
    storeCache.beefs = previousBeefs;
  }
  if ((!Array.isArray(storeCache.payments) || storeCache.payments.length === 0) && previousPayments.length > 0) {
    // only merge payments if missing, to not lose history
    storeCache.payments = previousPayments;
  }

  // CRITICAL: After blind import from user-provided JSON (which may contain mangled admin record from old bad state),
  // always sanitize the admin by email: force correct displayName, empty teams, correct code.
  // This prevents "admin shows as Obed" (or any other name) after restore, even if the exported JSON had the admin email entry corrupted.
  // User theory about "first in list" is possible if merge or some UI picked [0], but root is mangled record on the admin email.
  try {
    let adminIdx = (storeCache.managers || []).findIndex(m => m.email && m.email.toLowerCase() === ADMIN_EMAIL.toLowerCase());
    if (adminIdx >= 0) {
      const a = storeCache.managers[adminIdx];
      a.displayName = "Bolade Oladejo";
      a.accessCode = ADMIN_ACCESS_CODE;
      a.fpl = { teamId: "", teamName: "" };
      a.ucl = { teamId: "", teamName: "" };
      a.fplClubName = "";
      a.payoutDetails = a.payoutDetails || "";
      a.isAdmin = true;
    } else {
      // ensure it exists
      storeCache.managers = storeCache.managers || [];
      storeCache.managers.push({
        id: generateId("mgr"),
        displayName: "Bolade Oladejo",
        email: ADMIN_EMAIL,
        accessCode: ADMIN_ACCESS_CODE,
        fpl: { teamId: "", teamName: "" },
        ucl: { teamId: "", teamName: "" },
        payoutDetails: "",
        fplClubName: "",
        createdAt: nowISO(),
        isAdmin: true
      });
    }
  } catch (e) { console.warn("admin sanitize after import failed", e.message); }

  // Re-write managers atomic with the sanitized admin (so the fix sticks to disk even if export was bad)
  writeAtomicCollection('managers', storeCache.managers || []);
  writeAtomicCollection('settings', storeCache.settings || {});

  // Ensure beef paidBy is restored + run full reconstruction (payments in export can recover any missing beef records)
  try { reconstructBeefsFromPayments(storeCache); } catch (e) {}
  if (Array.isArray(storeCache.beefs) && Array.isArray(storeCache.payments)) {
    storeCache.beefs.forEach(b => {
      if (!b.paidBy) b.paidBy = {};
      storeCache.payments.filter(p => p.type === 'beef_stake' && p.beefId === b.id && p.status === 'confirmed' && p.disposition !== 'wallet_refund').forEach(p => {
        if (!b.paidBy[p.managerId]) {
          b.paidBy[p.managerId] = { amount: p.amount || b.stake || 0, ref: p.reference, paidAt: p.confirmedAt || p.at };
          b.totalStaked = (b.totalStaked || 0) + (p.amount || b.stake || 0);
        }
      });
    });
  }
  // CRITICAL: Re-derive runner-up pots from the (now restored) paid beef/sponsor records.
  // This fixes the case where exported settings had 0 for runner pots even though beefs were paid.
  try { reconcileRunnerUpPots(storeCache); } catch (e) {}
  // Re-force the beefs atomic right after restore in case reconstruction added anything
  writeAtomicCollection('beefs', storeCache.beefs || []);
  writeAtomicCollection('settings', storeCache.settings || {});
  // Canonical administrator has already been sanitized above. Record the recovery
  // in the same persistence pass instead of invoking two more full-store writes.
  const after = (storeCache.managers || []).length;
  if (!Array.isArray(storeCache.events)) storeCache.events = [];
  storeCache.events.unshift({ id: generateId("evt"), type: "restored_from_export",
    payload: { before, after, managers: after }, at: nowISO() });
  if (storeCache.events.length > 200) storeCache.events.length = 200;
  console.info("[restore] Persisting recovered backup");
  await persistStore();
  // persistStore handles its own errors, so verify actual disk and SQLite records
  // before ever reporting a successful restore to the commissioner.
  const persisted = {};
  for (const key of ["managers", "payments", "ledger"]) {
    const row = db.prepare("SELECT value FROM store WHERE key = ?").get(key);
    persisted[key] = row ? JSON.parse(row.value) : null;
  }
  const sidecar = readSidecarData();
  const expected = snapshotCounts(storeCache);
  for (const key of ["managers", "payments", "ledger"]) {
    if (!Array.isArray(persisted[key]) || !sidecar || !Array.isArray(sidecar[key]) ||
        JSON.stringify(persisted[key]) !== JSON.stringify(storeCache[key]) ||
        JSON.stringify(sidecar[key]) !== JSON.stringify(storeCache[key]) ||
        expected[key] < incomingCounts[key]) {
      throw new Error("Restore read-back verification failed for " + key);
    }
  }
  console.info("[restore] Verified SQLite and sidecar counts", expected);
  return res.json({
    ok: true,
    before,
    after: expected.managers,
    counts: expected,
    message: `Restored and verified: ${expected.managers} managers, ${expected.payments} payments and ${expected.ledger} ledger entries.`
  });
  } catch (err) {
    console.error("[restore] Restore could not be confirmed:", err.message);
    if (!res.headersSent) return res.status(500).json({ error: "Restore could not be verified. Check recovery status before retrying; the original backup is still required." });
  }
});

// === ADMIN SUPERPOWERS FOR SMOOTH SEASON RUN ===

// Repair / resurrect beefs from payments + force atomic writes.
// Call this after restoring a JSON or if you suspect any beef disappeared.
// This is the key "make beefs immortal" helper.
app.post("/api/admin/repair-beefs", async (req, res) => {
  if (!DEMO_MODE) {
    const adminTok = req.headers['x-admin-token'] || req.headers['x-sync-token'] || req.query.token;
    let allowed = !!(SYNC_TOKEN && adminTok === SYNC_TOKEN);
    if (!allowed) {
      const bearer = req.headers.authorization?.replace("Bearer ", "") || req.query.token;
      if (bearer) {
        const decoded = verifyToken(bearer);
        if (decoded && decoded.managerId) {
          const mgr = getManagerById(decoded.managerId);
          if (mgr && mgr.email && mgr.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()) {
            allowed = true;
          }
        }
      }
    }
    if (!allowed) return res.status(401).json({ error: "Unauthorized" });
  }

  const s = await loadStore();
  const beforeCount = (s.beefs || []).length;

  const recovered = reconstructBeefsFromPayments(s);

  // Re-derive the runner-up pots from paid beefs (this is what populates first/second after a restore of paid beefs)
  const runnerPots = reconcileRunnerUpPots(s);

  // Force full durability writes for beefs + related
  writeAtomicCollection('beefs', s.beefs || []);
  writeAtomicCollection('payments', s.payments || []);
  writeAtomicCollection('settings', s.settings || {});
  writeAtomicCollection('ledger', s.ledger || []);
  writeAtomicSidecar(s);
  await persistStore();

  const afterCount = (s.beefs || []).length;

  // Return nice summary
  const summary = (s.beefs || []).map(b => ({
    id: b.id,
    category: b.category,
    stake: b.stake,
    status: b.status,
    totalStaked: b.totalStaked || 0,
    prizePot: b.prizePot || 0,
    paidCount: Object.keys(b.paidBy || {}).length,
    reconstructed: !!b.reconstructed || !!b.reconstructedOnPay || !!b.recoveredForUser
  }));

  await logEvent("admin_repair_beefs", { before: beforeCount, after: afterCount, recovered });

  res.json({
    ok: true,
    beforeBeefCount: beforeCount,
    afterBeefCount: afterCount,
    recoveredFromPayments: recovered,
    runnerUpPots: runnerPots,
    beefs: summary,
    message: `Beefs repaired. ${beforeCount} → ${afterCount} (recovered ${recovered}). Runner-up pots now ${runnerPots.first}/${runnerPots.second}. All atomics + sidecar written. Hard refresh the UI.`
  });
});

// Nuclear force persist of EVERY collection to atomics + sidecar.
// Use after restore, big manual edits, or if you want belt+suspenders durability before redeploy.
app.post("/api/admin/force-persist-all", async (req, res) => {
  if (!DEMO_MODE) {
    const adminTok = req.headers['x-admin-token'] || req.headers['x-sync-token'] || req.query.token;
    let allowed = !!(SYNC_TOKEN && adminTok === SYNC_TOKEN);
    if (!allowed) {
      const bearer = req.headers.authorization?.replace("Bearer ", "") || req.query.token;
      if (bearer) {
        const decoded = verifyToken(bearer);
        if (decoded && decoded.managerId) {
          const mgr = getManagerById(decoded.managerId);
          if (mgr && mgr.email && mgr.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()) allowed = true;
        }
      }
    }
    if (!allowed) return res.status(401).json({ error: "Unauthorized" });
  }

  const s = await loadStore();

  // Write every important collection
  const collections = ['managers', 'payments', 'ledger', 'beefs', 'sponsorships', 'challenges', 'scores', 'h2h', 'events', 'complaints', 'potBoosts'];
  collections.forEach(c => {
    writeAtomicCollection(c, s[c] || (c === 'settings' ? s.settings : []));
  });
  if (s.settings) writeAtomicCollection('settings', s.settings);
  if (s.cup) writeAtomicCollection('cup', s.cup);
  writeAtomicSidecar(s);

  await persistStore();

  res.json({
    ok: true,
    message: "Force persisted ALL collections to atomics + sidecar + DB. Beefs, pots, everything hardened.",
    beefCount: (s.beefs || []).length,
    firstRunnerUp: s.settings.firstRunnerUpPot || 0,
    secondRunnerUp: s.settings.secondRunnerUpPot || 0
  });
});

// Manual adjustment to runner-up pots (60/40 house cuts).
// Use for corrections after restore or manual awards. Delta can be positive or negative.
app.post("/api/admin/adjust-runner-up-pots", async (req, res) => {
  if (!DEMO_MODE) {
    const adminTok = req.headers['x-admin-token'] || req.headers['x-sync-token'] || req.query.token;
    let allowed = !!(SYNC_TOKEN && adminTok === SYNC_TOKEN);
    if (!allowed) {
      const bearer = req.headers.authorization?.replace("Bearer ", "") || req.query.token;
      if (bearer) {
        const decoded = verifyToken(bearer);
        if (decoded && decoded.managerId) {
          const mgr = getManagerById(decoded.managerId);
          if (mgr && mgr.email && mgr.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()) allowed = true;
        }
      }
    }
    if (!allowed) return res.status(401).json({ error: "Unauthorized" });
  }

  const { firstDelta = 0, secondDelta = 0, note = "Admin manual adjustment" } = req.body || {};
  const s = await loadStore();

  const beforeFirst = s.settings.firstRunnerUpPot || 0;
  const beforeSecond = s.settings.secondRunnerUpPot || 0;

  s.settings.firstRunnerUpPot = Math.max(0, beforeFirst + Number(firstDelta));
  s.settings.secondRunnerUpPot = Math.max(0, beforeSecond + Number(secondDelta));

  s.ledger.push({
    id: generateId("ldg"),
    type: "admin_pot_adjust",
    managerId: "admin",
    amount: 0,
    note: `${note} (1st: ${firstDelta}, 2nd: ${secondDelta})`,
    at: nowISO()
  });

  writeAtomicCollection('settings', s.settings);
  writeAtomicCollection('ledger', s.ledger);
  writeAtomicSidecar(s);
  await persistStore();

  res.json({
    ok: true,
    before: { first: beforeFirst, second: beforeSecond },
    after: { first: s.settings.firstRunnerUpPot, second: s.settings.secondRunnerUpPot },
    message: `Runner-up pots adjusted. 1st: ${beforeFirst} → ${s.settings.firstRunnerUpPot}, 2nd: ${beforeSecond} → ${s.settings.secondRunnerUpPot}`
  });
});

// Preview who would win 1st/2nd runner up pots right now (based on current FPL league standings)
app.get("/api/admin/preview-runner-ups", async (req, res) => {
  if (!DEMO_MODE) {
    const adminTok = req.headers['x-admin-token'] || req.headers['x-sync-token'] || req.query.token;
    let allowed = !!(SYNC_TOKEN && adminTok === SYNC_TOKEN);
    if (!allowed) {
      const bearer = req.headers.authorization?.replace("Bearer ", "") || req.query.token;
      if (bearer) {
        const decoded = verifyToken(bearer);
        if (decoded && decoded.managerId) {
          const mgr = getManagerById(decoded.managerId);
          if (mgr && mgr.email && mgr.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()) allowed = true;
        }
      }
    }
    if (!allowed) return res.status(401).json({ error: "Unauthorized" });
  }
  const s = await loadStore();
  const lids = s.settings.leagueIds || {};
  // Very simple projection using current scores if available, else paid managers order
  let sorted = [];
  if (lids.fplClassic && s.scores && s.scores.length) {
    const latest = Math.max(...s.scores.filter(sc => sc.competition === 'fpl').map(sc => sc.round || 0));
    const fplScores = s.scores.filter(sc => sc.competition === 'fpl' && sc.round === latest);
    sorted = [...fplScores].sort((a,b) => b.points - a.points).slice(0,3);
  } else {
    const paid = getEligibleManagers('fpl');
    sorted = paid.slice(0,3).map((m,i) => ({managerId: m.id, points: 100 - i*10, displayName: m.displayName}));
  }
  const firstPot = s.settings.firstRunnerUpPot || 0;
  const secondPot = s.settings.secondRunnerUpPot || 0;
  res.json({
    projected1st: sorted[0] ? { manager: sorted[0].displayName || sorted[0].managerId, pot: firstPot } : null,
    projected2nd: sorted[1] ? { manager: sorted[1].displayName || sorted[1].managerId, pot: secondPot } : null,
    note: "Based on latest FPL scores or paid list. Use settle-end-season at true end of season."
  });
});

// Dedicated clear wallet deduct (admin superpower). Uses same ledger as manual-credit.
app.post("/api/admin/deduct-wallet", async (req, res) => {
  if (!DEMO_MODE) {
    const adminTok = req.headers['x-admin-token'] || req.headers['x-sync-token'] || req.query.token;
    let allowed = !!(SYNC_TOKEN && adminTok === SYNC_TOKEN);
    if (!allowed) {
      const bearer = req.headers.authorization?.replace("Bearer ", "") || req.query.token;
      if (bearer) {
        const decoded = verifyToken(bearer);
        if (decoded && decoded.managerId) {
          const mgr = getManagerById(decoded.managerId);
          if (mgr && mgr.email && mgr.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()) allowed = true;
        }
      }
    }
    if (!allowed) return res.status(401).json({ error: "Unauthorized" });
  }
  const { managerId, amount, note = "Admin wallet deduct" } = req.body || {};
  const s = await loadStore();
  const target = s.managers.find(m => m.id === managerId) || s.managers.find(m => m.email && m.email.toLowerCase() === (managerId||'').toLowerCase());
  if (!target) return res.status(404).json({ error: "Manager not found" });
  const deductAmt = -Math.abs(Number(amount) || 0);
  if (deductAmt === 0) return res.status(400).json({ error: "Amount required" });
  s.ledger.push({
    id: generateId("ldg"),
    type: "wallet_deduct",
    managerId: target.id,
    amount: deductAmt,
    note,
    at: nowISO()
  });
  writeAtomicCollection('ledger', s.ledger);
  await persistStore();
  res.json({ ok: true, newBalance: getWalletBalance(target.id), message: `Deducted ₦${Math.abs(deductAmt)} from ${target.displayName}. Reason: ${note}` });
});

// ID mappings visibility superpower - shows exactly what IDs are stored for auto logic (beef, H2H, runner ups, cup)
app.get("/api/admin/id-mappings", async (req, res) => {
  if (!DEMO_MODE) {
    const adminTok = req.headers['x-admin-token'] || req.headers['x-sync-token'] || req.query.token;
    let allowed = !!(SYNC_TOKEN && adminTok === SYNC_TOKEN);
    if (!allowed) {
      const bearer = req.headers.authorization?.replace("Bearer ", "") || req.query.token;
      if (bearer) {
        const decoded = verifyToken(bearer);
        if (decoded && decoded.managerId) {
          const mgr = getManagerById(decoded.managerId);
          if (mgr && mgr.email && mgr.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()) allowed = true;
        }
      }
    }
    if (!allowed) return res.status(401).json({ error: "Unauthorized" });
  }
  const s = await loadStore();
  const mappings = (s.managers || []).map(m => ({
    id: m.id,
    name: m.displayName,
    email: m.email,
    fplTeamId: m.fpl && m.fpl.teamId || '',
    uclTeamId: m.ucl && m.ucl.teamId || '',
    fplClub: m.fplClubName || '',
    payout: m.payoutDetails || ''
  }));
  res.json({
    leagueIds: s.settings.leagueIds || {},
    h2hFixtures: s.settings.h2hFixtures || {},
    managers: mappings,
    note: "Use these exact IDs for FPL API calls, auto beef resolution, H2H standings, and runner-up calculations. Update via manager edit."
  });
});

// Force settle a specific round (for weekly pots + trigger auto beefs for that round)
app.post("/api/admin/force-settle-round", async (req, res) => {
  if (!DEMO_MODE) {
    const adminTok = req.headers['x-admin-token'] || req.headers['x-sync-token'] || req.query.token;
    let allowed = !!(SYNC_TOKEN && adminTok === SYNC_TOKEN);
    if (!allowed) {
      const bearer = req.headers.authorization?.replace("Bearer ", "") || req.query.token;
      if (bearer) {
        const decoded = verifyToken(bearer);
        if (decoded && decoded.managerId) {
          const mgr = getManagerById(decoded.managerId);
          if (mgr && mgr.email && mgr.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()) allowed = true;
        }
      }
    }
    if (!allowed) return res.status(401).json({ error: "Unauthorized" });
  }
  const { comp = 'fpl', round, announceUclFinalized = false } = req.body || {};
  const s = await loadStore();
  const r = Number(round) || ((s.settings.currentRound && s.settings.currentRound[comp]) || 1) - 1;
  // Trigger settle logic for the round
  try {
    await settleWeeklyPot(comp, r, {explicitUclFinalize:comp==="ucl" && announceUclFinalized===true});
  } catch(e) {return res.status(503).json({error:"Settlement could not be verified. Check final scores and retry."});}
  if(comp==="fpl" && (await safeFetchJSON(FPL_BASE+"/bootstrap-static/"))?.events?.some(e=>e.id===r&&officialFplFinal(e)))await autoSettleBeefs(r);
  await persistStore();
  const settled=(getStore().ledger||[]).some(l=>l.type==="weekly_win"&&l.competition===comp&&Number(l.round)===r);
  res.json({ok:settled,round:r,comp,message:settled?`Round ${r} settled or already settled. Check ledger.`:`Round ${r} not settled: official finality or complete scores missing.`});
});

// Simulate a round (mock scores for testing pots/beefs without real FPL sync)
app.post("/api/admin/simulate-round", async (req, res) => {
  if (!DEMO_MODE) {
    const adminTok = req.headers['x-admin-token'] || req.headers['x-sync-token'] || req.query.token;
    let allowed = !!(SYNC_TOKEN && adminTok === SYNC_TOKEN);
    if (!allowed) {
      const bearer = req.headers.authorization?.replace("Bearer ", "") || req.query.token;
      if (bearer) {
        const decoded = verifyToken(bearer);
        if (decoded && decoded.managerId) {
          const mgr = getManagerById(decoded.managerId);
          if (mgr && mgr.email && mgr.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()) allowed = true;
        }
      }
    }
    if (!allowed) return res.status(401).json({ error: "Unauthorized" });
  }
  const { comp = 'fpl', round, scores = {} } = req.body || {}; // scores: { managerIdOrEmail: points }
  const s = await loadStore();
  const r = Number(round) || (s.settings.currentRound[comp] || 1);
  Object.entries(scores).forEach(([key, pts]) => {
    const mgr = s.managers.find(mm => mm.id === key || (mm.email||'').toLowerCase() === key.toLowerCase());
    if (mgr) {
      s.scores = s.scores || [];
      const existing = s.scores.find(sc => sc.managerId === mgr.id && sc.competition === comp && sc.round === r);
      const entry = { id: generateId('sc'), managerId: mgr.id, competition: comp, round: r, points: Number(pts), isFinal: true, simulated: true, at: nowISO() };
      if (existing) Object.assign(existing, entry);
      else s.scores.push(entry);
    }
  });
  await persistStore();
  res.json({ ok: true, message: `Simulated round ${r} for ${comp}. ${Object.keys(scores).length} managers updated. Now run settle or projections.` });
});

// Admin confirms manual payout (fallback ONLY when auto Paystack failed).
// Finds the original request entry (which already debited) and flips its type/note.
// Never double-debits. Successes from auto are already recorded as payout_completed.
app.post("/api/admin/confirm-payout", async (req, res) => {
  if (!DEMO_MODE) {
    const adminTok = req.headers['x-admin-token'] || req.headers['x-sync-token'] || req.query.token;
    let allowed = !!(SYNC_TOKEN && adminTok === SYNC_TOKEN);
    if (!allowed) {
      const bearer = req.headers.authorization?.replace("Bearer ", "") || req.query.token;
      if (bearer) {
        const decoded = verifyToken(bearer);
        if (decoded && decoded.managerId) {
          const mgr = getManagerById(decoded.managerId);
          if (mgr && mgr.email && mgr.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()) {
            allowed = true;
          }
        }
      }
    }
    if (!allowed) return res.status(401).json({ error: "Unauthorized" });
  }

  const { managerId, amount } = req.body || {};
  if (!managerId || !amount) return res.status(400).json({ error: "managerId and amount required" });

  const s = await loadStore();
  const amt = Number(amount);
  // Find most recent payout request/pending/completed for this manager+amount (reverse for newest)
  // IMPORTANT: never add a second negative debit here — the original request already debited the wallet.
  const payoutEntry = (s.ledger || []).slice().reverse().find(l =>
    l.managerId === managerId &&
    (Math.abs(l.amount || 0) === amt||Number(l.bankAmount)===amt) &&
    (l.type === "payout_requested" || l.type === "payout_completed" || l.type === "payout_confirmed")
  );

  if(["pending","success","manual-confirmed","awaiting_approval","rejected"].includes(payoutEntry?.transferStatus))return res.status(409).json({error:"Verify transfer status; pending or completed withdrawals must not be paid manually."});
  if (payoutEntry) {
    payoutEntry.transferStatus="manual-confirmed";
    payoutEntry.note = `Payout confirmed by admin — manual bank transfer completed.`;
    payoutEntry.type = "payout_confirmed";
    payoutEntry.confirmedAt = nowISO();
  } else {
    // No matching debit entry found — do NOT create a new negative (would double-debit).
    // Record a zero-amount confirmation note only for audit.
    s.ledger.push({
      id: generateId("ldg"),
      type: "payout_confirmed",
      managerId,
      amount: 0,
      note: `Admin manual payout confirmed (no prior request entry) — external transfer of ₦${amt} recorded for audit.`,
      at: nowISO()
    });
  }

  await logEvent("payout_confirmed_manual", { managerId, amount: amt });
  writeAtomicSidecar(s);
  writeAtomicCollection('ledger', s.ledger);
  await persistStore();

  const mgr=s.managers.find(m=>m.id===managerId);
  await queueAdminEvent("withdrawal-manual:"+(payoutEntry?.id||managerId+":"+amt),"DLeague | Manual withdrawal confirmed",["Manager: "+(mgr?.displayName||managerId),"Amount: "+notificationMoney(amt),"Ledger updated without double debit."],true);

  res.json({ ok: true, message: "Manual payout confirmed (fallback path). Ledger entry updated (no double debit). Admin notified." });
});

// Admin cancel challenge
app.post("/api/admin/cancel-challenge", async (req, res) => {
  if (!DEMO_MODE) {
    const adminTok = req.headers['x-admin-token'] || req.headers['x-sync-token'] || req.query.token;
    let allowed = !!(SYNC_TOKEN && adminTok === SYNC_TOKEN);
    if (!allowed) {
      const bearer = req.headers.authorization?.replace("Bearer ", "") || req.query.token;
      if (bearer) {
        const decoded = verifyToken(bearer);
        if (decoded && decoded.managerId) {
          const mgr = getManagerById(decoded.managerId);
          if (mgr && mgr.email && mgr.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()) {
            allowed = true;
          }
        }
      }
    }
    if (!allowed) return res.status(403).json({ error: "Unauthorized" });
  }

  const { id, reason } = req.body || {};
  if (!id) return res.status(400).json({ error: "challenge id required" });

  const s = await loadStore();
  const ch = s.challenges.find(c => c.id === id);
  if (!ch) return res.status(404).json({ error: "Challenge not found" });
  if (ch.status !== "open") return res.status(400).json({ error: "Challenge is not open" });

  ch.status = "cancelled";
  ch.cancelReason = reason || "Cancelled by admin";
  await persistStore();
  await logEvent("challenge_cancelled", { id, title: ch.title, reason: ch.cancelReason, by: "admin" });

  // challenge cancel removed as per request - no longer using challenges
});

// Admin cancel sponsorship / award
app.post("/api/admin/cancel-sponsorship", async (req, res) => {
  if (!DEMO_MODE) {
    const adminTok = req.headers['x-admin-token'] || req.headers['x-sync-token'] || req.query.token;
    let allowed = !!(SYNC_TOKEN && adminTok === SYNC_TOKEN);
    if (!allowed) {
      const bearer = req.headers.authorization?.replace("Bearer ", "") || req.query.token;
      if (bearer) {
        const decoded = verifyToken(bearer);
        if (decoded && decoded.managerId) {
          const mgr = getManagerById(decoded.managerId);
          if (mgr && mgr.email && mgr.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()) {
            allowed = true;
          }
        }
      }
    }
    if (!allowed) return res.status(403).json({ error: "Unauthorized" });
  }

  const { id, reason } = req.body || {};
  if (!id) return res.status(400).json({ error: "sponsorship id required" });

  const s = await loadStore();
  const idx = (s.sponsorships || []).findIndex(sp => sp.id === id);
  if (idx === -1) return res.status(404).json({ error: "Sponsorship not found" });

  const removed = s.sponsorships.splice(idx, 1)[0];
  await persistStore();
  await logEvent("sponsorship_cancelled", { id, sponsor: removed.sponsor, amount: removed.amount, reason: reason || "Cancelled by admin", by: "admin" });

  res.json({ ok: true, message: `Sponsorship by ${removed.sponsor} cancelled.` });
});

// Admin manual credit / adjustment for known missing winnings (e.g. after recovery from lost state)
// Adds directly to ledger so wallet balance updates immediately. Use negative amount for debit.
app.post("/api/admin/manual-credit", async (req, res) => {
  if (!DEMO_MODE) {
    const adminTok = req.headers['x-admin-token'] || req.headers['x-sync-token'] || req.query.token;
    let allowed = !!(SYNC_TOKEN && adminTok === SYNC_TOKEN);
    if (!allowed) {
      const bearer = req.headers.authorization?.replace("Bearer ", "") || req.query.token;
      if (bearer) {
        const decoded = verifyToken(bearer);
        if (decoded && decoded.managerId) {
          const mgr = getManagerById(decoded.managerId);
          if (mgr && mgr.email && mgr.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()) {
            allowed = true;
          }
        }
      }
    }
    if (!allowed) return res.status(401).json({ error: "Unauthorized" });
  }

  const { managerId, email, amount, note, competition } = req.body || {};
  if (!amount || !note) return res.status(400).json({ error: "amount and note required" });

  const s = await loadStore();
  let targetMgr = null;
  if (managerId) targetMgr = s.managers.find(m => m.id === managerId);
  if (!targetMgr && email) targetMgr = s.managers.find(m => m.email && m.email.toLowerCase() === String(email).toLowerCase());

  if (!targetMgr) return res.status(404).json({ error: "Manager not found (use managerId or email)" });

  const credit = {
    id: generateId("ldg"),
    type: "manual_credit",
    managerId: targetMgr.id,
    competition: competition || "fpl",
    round: s.settings.currentRound ? (s.settings.currentRound.fpl || null) : null,
    amount: Number(amount),
    note: String(note).slice(0, 300),
    at: nowISO(),
    by: "admin"
  };
  s.ledger.push(credit);
  await logEvent("manual_credit", { managerId: targetMgr.id, email: targetMgr.email, amount: credit.amount, note: credit.note });
  await persistStore();
  res.json({ ok: true, message: `Manual credit of ₦${amount} added to ${targetMgr.displayName}. Wallet will reflect on next refresh.`, ledgerEntry: credit });
});

// Admin sets the real league IDs for FPL classic, H2H, and UCL for accurate standings, auto-awards, H2H
app.post("/api/admin/set-leagues", async (req, res) => {
  if (!DEMO_MODE) {
    // Reuse admin auth check
    const adminTok = req.headers['x-admin-token'] || req.headers['x-sync-token'] || req.query.token;
    let allowed = !!(SYNC_TOKEN && adminTok === SYNC_TOKEN);
    if (!allowed) {
      const bearer = req.headers.authorization?.replace("Bearer ", "") || req.query.token;
      if (bearer) {
        const decoded = verifyToken(bearer);
        if (decoded && decoded.managerId) {
          const mgr = getManagerById(decoded.managerId);
          if (mgr && mgr.email && mgr.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()) {
            allowed = true;
          }
        }
      }
    }
    if (!allowed) return res.status(401).json({ error: "Unauthorized" });
  }

  const { fplClassic, fplH2h, ucl } = req.body || {};
  const s = await loadStore();
  if (String((s.settings.leagueIds || {}).fplH2h || '') !== String(fplH2h || '')) {
    // Old league pairings must never be displayed for the newly selected H2H league.
    s.settings.h2hAutoFixtures = {};
    s.settings.h2hAutoSync = {};
  }
  s.settings.leagueIds = {
    fplClassic: fplClassic || "",
    fplH2h: fplH2h || "",
    ucl: ucl || ""
  };
  writeAtomicSidecar(s);
  writeAtomicCollection('settings', s.settings);
  await persistStore();
  try { await populateH2HFixtures(s); await persistStore(); } catch (e) {}
  await logEvent("leagues_configured", { fplClassic, fplH2h, ucl });
  res.json({ ok: true, leagueIds: s.settings.leagueIds, message: "League IDs saved. If fplH2h set, real H2H ranks/records will show in FPL list + H2H box (map uses manager fplTeam.teamId == FPL entry id)." });
});

// Re-fetch official H2H fixtures for any GW. Manual fixtures remain untouched.
app.post('/api/admin/sync-h2h-fixtures', async (req, res) => {
  if (!isAdminRequest(req)) return res.status(403).json({ error: 'Unauthorized' });
  const s = await loadStore();
  const gw = Number((req.body || {}).gw || (s.settings.currentRound || {}).fpl);
  if (!Number.isInteger(gw) || gw < 1 || gw > 38) {
    return res.status(400).json({ error: 'GW must be between 1 and 38' });
  }
  const status = await syncH2HFixtures(s, gw, true);
  await persistStore();
  res.status(status.ok ? 200 : 502).json({ ...status, gw,
    message: status.ok ? 'Official H2H fixtures imported' : 'Existing fixtures preserved' });
});

// Admin sets H2H fixtures per GW (managerId -> opponentId) for next fixtures display. GW1 concluded.
app.post("/api/admin/set-h2h-fixtures", async (req, res) => {
  if (!DEMO_MODE) {
    const adminTok = req.headers['x-admin-token'] || req.headers['x-sync-token'] || req.query.token;
    let allowed = !!(SYNC_TOKEN && adminTok === SYNC_TOKEN);
    if (!allowed) {
      const bearer = req.headers.authorization?.replace("Bearer ", "") || req.query.token;
      if (bearer) {
        const decoded = verifyToken(bearer);
        if (decoded && decoded.managerId) {
          const mgr = getManagerById(decoded.managerId);
          if (mgr && mgr.email && mgr.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()) {
            allowed = true;
          }
        }
      }
    }
    if (!allowed) return res.status(401).json({ error: "Unauthorized" });
  }
  const { gw, fixtures } = req.body || {};
  const s = await loadStore();
  s.settings.h2hFixtures = s.settings.h2hFixtures || {};
  if (gw) {
    s.settings.h2hFixtures[gw] = fixtures || {};
  }
  writeAtomicSidecar(s);
  await persistStore();
  res.json({ ok: true, message: "H2H fixtures saved for GW" + gw });
});

// Admin manual entry for UCL MD points (since no reliable public picks API for UCL Fantasy).
// Points are entered manually, then "finalize" calls settle which credits the winner.
app.post("/api/admin/set-ucl-md-scores", async (req, res) => {
  if (!DEMO_MODE) {
    const adminTok = req.headers['x-admin-token'] || req.headers['x-sync-token'] || req.query.token;
    let allowed = !!(SYNC_TOKEN && adminTok === SYNC_TOKEN);
    if (!allowed) {
      const bearer = req.headers.authorization?.replace("Bearer ", "") || req.query.token;
      if (bearer) {
        const decoded = verifyToken(bearer);
        if (decoded && decoded.managerId) {
          const mgr = getManagerById(decoded.managerId);
          if (mgr && mgr.email && mgr.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()) {
            allowed = true;
          }
        }
      }
    }
    if (!allowed) return res.status(401).json({ error: "Unauthorized" });
  }
  const { md:rawMd, scores } = req.body || {}; // scores: { managerId: points }
  const md=Number(rawMd);
  if (!Number.isInteger(md)||md<1||md>17||!scores||typeof scores !== 'object'||Array.isArray(scores)) return res.status(400).json({ error: 'md and scores required' });

  const s = await loadStore();
  if((s.ledger||[]).some(l=>l.type==='weekly_win'&&l.competition==='ucl'&&Number(l.round)===md))return res.status(409).json({error:'Already settled; corrections require a documented admin review.'});
  Object.entries(scores).forEach(([mgrId, pts]) => {
    const num=Number(pts);
    if(pts===null||pts===''||!Number.isSafeInteger(num)||!s.managers.some(m=>m.id===mgrId))return;
    // Upsert as final (admin entered)
    upsertScore(s, mgrId, 'ucl', md, num, 'manual-admin', true, {});
  });
  s.scores = mergeScoresPreferNumeric(s.scores, []);
  writeAtomicCollection('scores', s.scores || []);
  writeAtomicSidecar(s);
  await persistStore();
  await autoSettleIfNeeded("ucl");
  res.json({ ok: true, message: `UCL MD${md} scores saved. Settlement runs when every paid manager has a final score.` });
});

// Admin chooses which UCL matchday the clubhouse shows. Does not settle or move money.
// A settled matchday stays on screen: choosing an earlier MD keeps the latest settled one.
app.post("/api/admin/set-current-ucl-md", async (req, res) => {
  if (!DEMO_MODE && !isAdminRequest(req)) return res.status(401).json({ error: "Unauthorized" });
  const md = Number((req.body || {}).md);
  if (!Number.isInteger(md) || md < 1 || md > 17) {
    return res.status(400).json({ error: "md must be a whole number from 1 to 17" });
  }
  const s = await loadStore();
  s.settings.currentRound = s.settings.currentRound || { fpl: 1, ucl: 1 };
  s.settings.currentRound.ucl = md;
  const settled = highestSettledUclMd(s);
  if (md < settled) s.settings.currentRound.ucl = settled;
  writeAtomicSidecar(s);
  writeAtomicCollection("settings", s.settings);
  await persistStore();
  const shown = s.settings.currentRound.ucl;
  const message = md < settled
    ? `UCL is showing MD${shown}. That is the latest settled matchday.`
    : `UCL is showing MD${shown}.`;
  res.json({ ok: true, currentRound: s.settings.currentRound, message });
});

// Admin toggles league lock (simple manual control, no date logic)
app.post("/api/admin/set-league-lock", async (req, res) => {
  if (!DEMO_MODE) {
    const adminTok = req.headers['x-admin-token'] || req.headers['x-sync-token'] || req.query.token;
    let allowed = !!(SYNC_TOKEN && adminTok === SYNC_TOKEN);
    if (!allowed) {
      const bearer = req.headers.authorization?.replace("Bearer ", "") || req.query.token;
      if (bearer) {
        const decoded = verifyToken(bearer);
        if (decoded && decoded.managerId) {
          const mgr = getManagerById(decoded.managerId);
          if (mgr && mgr.email && mgr.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()) {
            allowed = true;
          }
        }
      }
    }
    if (!allowed) return res.status(401).json({ error: "Unauthorized" });
  }

  const { locked, fplLocked, uclLocked } = req.body || {};
  const s = await loadStore();
  if (typeof fplLocked !== 'undefined') s.settings.leagueLocked.fpl = !!fplLocked;
  if (typeof uclLocked !== 'undefined') s.settings.leagueLocked.ucl = !!uclLocked;
  if (typeof locked !== 'undefined') {
    s.settings.leagueLocked.fpl = !!locked;
    s.settings.leagueLocked.ucl = !!locked;
  }
  await persistStore();
  await logEvent("league_lock_toggled", { leagueLocked: s.settings.leagueLocked });
  const msg = `FPL: ${s.settings.leagueLocked.fpl ? 'LOCKED' : 'OPEN'}, UCL: ${s.settings.leagueLocked.ucl ? 'LOCKED' : 'OPEN'}`;
  res.json({ ok: true, leagueLocked: s.settings.leagueLocked, message: msg });
});

// Admin edit service fees (houseFplAdmin / houseUclAdmin) to reflect actual collected.
// Additional payments flow into house via normal confirm/mark-paid paths using COMP.adminFee split.
// This allows correction/adjust without being limited to per-payment houseFee.
app.post("/api/admin/set-service-fees", async (req, res) => {
  if (!DEMO_MODE) {
    const adminTok = req.headers['x-admin-token'] || req.headers['x-sync-token'] || req.query.token;
    let allowed = !!(SYNC_TOKEN && adminTok === SYNC_TOKEN);
    if (!allowed) {
      const bearer = req.headers.authorization?.replace("Bearer ", "") || req.query.token;
      if (bearer) {
        const decoded = verifyToken(bearer);
        if (decoded && decoded.managerId) {
          const mgr = getManagerById(decoded.managerId);
          if (mgr && mgr.email && mgr.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()) {
            allowed = true;
          }
        }
      }
    }
    if (!allowed) return res.status(401).json({ error: "Unauthorized" });
  }

  const { fpl, ucl } = req.body || {};
  const s = await loadStore();
  if (typeof fpl !== 'undefined') {
    s.settings.houseFplAdmin = Math.max(0, Math.floor(Number(fpl) || 0));
  }
  if (typeof ucl !== 'undefined') {
    s.settings.houseUclAdmin = Math.max(0, Math.floor(Number(ucl) || 0));
  }
  await persistStore();
  await logEvent("service_fees_updated", { fpl: s.settings.houseFplAdmin, ucl: s.settings.houseUclAdmin });
  res.json({
    ok: true,
    serviceFees: { fpl: s.settings.houseFplAdmin || 0, ucl: s.settings.houseUclAdmin || 0 },
    message: `Service fees updated. FPL: ₦${s.settings.houseFplAdmin || 0} / UCL: ₦${s.settings.houseUclAdmin || 0}`
  });
});

// ---- Prediction of the Week (admin sets title+prize; managers vote; admin locks + splits winners) ----
app.get("/api/admin/whatsapp-status",async(req,res)=>{
  if(!isAdminRequest(req))return res.status(401).json({error:"Unauthorized"});
  const s=await loadStore();res.json({configured:!!whatsappConfig(),enabled:process.env.DLEAGUE_WHATSAPP_ENABLED==="true",receipts:Object.values(s.settings.whatsappReceipts||{}).map(({key,status,at})=>({key,status,at})).slice(-50)});
});

app.get("/api/predictions", async (req, res) => {
  const s = await loadStore();
  const suspended = PREDICTIONS_DISABLED || !!s.settings?.predictionsDisabled;
  const viewer = getAuthenticatedManager(req);
  const vid = viewer ? viewer.id : null;
  const list = getPredictionsList(s);
  res.json({
    disabled: suspended,
    current: suspended ? null : predictionForViewer(livePrediction(s), vid),
    recent: list.map(p => predictionForViewer(p, vid))
  });
});

// Explicit commissioner action only; no changes to published predictions on deploy.
app.post("/api/admin/prediction/:id/replace", async (req,res)=>{
  if(!isAdminRequest(req))return res.status(401).json({error:"Unauthorized"});
  const s=await loadStore(),list=getPredictionsList(s),old=list.find(p=>p.id===req.params.id);
  if(!old||old.status!=="locked"||!old.metric||old.answerType||!old.round)return res.status(409).json({error:"Only a locked legacy automatic prediction can be replaced."});
  const boot=await safeFetchJSON(FPL_BASE+"/bootstrap-static/");
  if(!Array.isArray(boot?.events))return res.status(503).json({error:"Official deadline unavailable."});
  fplEvents=boot.events;
  const event=nextOpenEvent(boot.events);
  if(!event||Number(event.id)!==Number(old.round)||entryDeadlinePassed(old.round,event.deadline_time))return res.status(409).json({error:"Replacement is allowed only before the same gameweek deadline."});
  if(list.some(p=>p.id!==old.id&&Number(p.round)===Number(old.round)&&p.status!=="superseded"))return res.status(409).json({error:"A replacement already exists."});
  if(Number(old.prize)!==5000||(s.sponsorships||[]).some(x=>x.predictionId===old.id)||(s.payments||[]).some(x=>x.predictionId===old.id&&["pending","confirmed"].includes(x.status)))return res.status(409).json({error:"Sponsored prediction needs commissioner reconciliation before replacement."});
  if((s.ledger||[]).some(l=>l.predictionId===old.id))return res.status(409).json({error:"Prediction already has financial entries."});
  const p=await buildOpenPrediction(s,event);
  if(!p||entryDeadlinePassed(old.round,event.deadline_time))return res.status(503).json({error:"No verified replacement question available."});
  // Re-check the in-memory record after asynchronous data retrieval.
  if(old.status!=="locked"||list.some(x=>x.id!==old.id&&Number(x.round)===Number(old.round)&&x.status!=="superseded"))return res.status(409).json({error:"Prediction changed; refresh first."});
  p.id=old.id+"-open-v2";p.replaces=old.id;
  old.status="superseded";old.supersededAt=nowISO();old.replacedBy=p.id;
  list.push(p);await persistStore();queuePredictionLaunch(p);
  return res.json({ok:true,prediction:predictionForViewer(p,null),message:"New prediction published; earlier entries retained in the archive and must be resubmitted."});
});

app.post("/api/admin/prediction", async (req, res) => {
  if (!isAdminRequest(req)) return res.status(401).json({ error: "Unauthorized" });
  const { title, prize, options } = req.body || {};
  const t = String(title || '').trim();
  const amt = Math.max(0, Math.floor(Number(prize) || 0));
  if (!t) return res.status(400).json({ error: "Title required" });
  const opts = parsePredictionOptions(options);
  const s = await loadStore();
  const list = getPredictionsList(s);
  let live = livePrediction(s);
  if(live?.metric)return res.status(409).json({error:"Automatic weekly prediction cannot be edited. Settle the existing prediction first."});
  if (live) {
    live.title = t;
    live.prize = amt;
    live.options = opts;
    live.updatedAt = nowISO();
  } else {
    live = {
      id: generateId("pred"),
      title: t,
      prize: amt,
      options: opts,
      status: "open",
      votes: [],
      winners: [],
      createdAt: nowISO()
    };
    list.push(live);
  }
  await persistStore();
  await logEvent("prediction_set", { id: live.id, title: live.title, prize: live.prize });
  res.json({ ok: true, prediction: live, message: `Prediction of the Week is live: ${live.title}` });
});

app.post("/api/predictions/:id/vote", async (req, res) => {
  const mgr = getAuthenticatedManager(req);
  if (!mgr) return res.status(401).json({ error: "Login required" });
  let text = String((req.body && (req.body.text || req.body.option)) || '').trim();
  if (!text) return res.status(400).json({ error: "Enter your prediction" });
  if (text.length > 280) return res.status(400).json({ error: "Keep it under 280 characters" });
  const s = await loadStore();
  const pred = getPredictionsList(s).find(p => p.id === req.params.id);
  if (!pred) return res.status(404).json({ error: "Prediction not found" });
  if(pred.round&&(pred.metric?predictionDeadlinePassed(pred):entryDeadlinePassed(pred.round,pred.deadlineAt)))return res.status(400).json({error:"Official FPL deadline has passed."});
  if(pred.metric&&!isFullyPaidFor(mgr,"fpl"))return res.status(403).json({error:"Paid FPL membership required."});
  if (pred.status !== "open") return res.status(400).json({ error: "Predictions are locked. No more entries." });
  if(pred.answerType){const canonical=canonicalPredictionAnswer(pred,text);if(canonical===null)return res.status(400).json({error:"Enter a valid exact answer from the eligible pool."});text=canonical;}
  const opts = parsePredictionOptions(pred.options);
  if (opts.length) {
    const match = opts.find(o => o.toLowerCase() === text.toLowerCase());
    if (!match) return res.status(400).json({ error: "Pick one of the listed options" });
    text = match;
  }
  pred.votes = pred.votes || [];
  const existing = pred.votes.find(v => v.managerId === mgr.id);
  if (existing) {
    existing.text = text;
    existing.at = nowISO();
  } else {
    pred.votes.push({ managerId: mgr.id, displayName: mgr.displayName, text, at: nowISO() });
  }
  await persistStore();
  res.json({ ok: true, prediction: predictionForViewer(pred, mgr.id), message: "Prediction saved." });
});

// Commissioner entry exception. Public deadlines are unchanged. Never overwrite a
// submitted pick, backdate an entry, or admit a new late pick after first kickoff.
function predictionDeadlinePassed(pred){
  // Never accept an unapproved vote after either the frozen or live deadline.
  const saved=Date.parse(pred.deadlineAt),live=Date.parse(fplEvents.find(e=>Number(e.id)===Number(pred.round))?.deadline_time||"");
  return !Number.isFinite(saved)||Date.now()>=Math.min(saved,Number.isFinite(live)?live:Infinity);
}
function predictionVoteEligible(pred,v){
  const at=Date.parse(v.at),deadline=Date.parse(pred.deadlineAt);
  if(!Number.isFinite(at)||!Number.isFinite(deadline))return false;
  if(at<deadline)return true;
  const kickoff=Date.parse(v.adminLateKickoffAt);
  return v.enteredByAdmin===true&&v.adminLateApproved===true&&Number.isFinite(kickoff)&&at<kickoff&&typeof v.adminLateReason==="string"&&v.adminLateReason.trim().length>0;
}
async function recordCommissionerPredictions(req,res,single=false){
  if(!isAdminRequest(req))return res.status(401).json({error:"Unauthorized"});
  const s=await loadStore(),pred=getPredictionsList(s).find(p=>p.id===req.params.id);
  if(!pred)return res.status(404).json({error:"Prediction not found"});
  if(!["open","locked"].includes(pred.status))return res.status(400).json({error:"Prediction is settled or superseded"});
  const inputs=single?[req.body||{}]:req.body?.votes;
  if(!Array.isArray(inputs)||!inputs.length||inputs.length>100)return res.status(400).json({error:"Enter 1–100 manager picks"});
  const late=!!pred.round&&(pred.metric?predictionDeadlinePassed(pred):entryDeadlinePassed(pred.round,pred.deadlineAt));
  let kickoffAt=null,reason="";
  if(late){
    reason=String(req.body?.lateReason||"").trim().slice(0,500);
    if(req.body?.approveLate!==true||!reason)return res.status(400).json({error:"Explicit commissioner late-entry approval and reason required"});
    const fixtures=await safeFetchJSON(FPL_BASE+"/fixtures/?event="+Number(pred.round));
    if(!Array.isArray(fixtures)||!fixtures.length||fixtures.some(f=>Number(f.event)!==Number(pred.round)||!Number.isFinite(Date.parse(f.kickoff_time))||f.started===true||f.finished===true||f.finished_provisional===true))return res.status(409).json({error:"Cannot verify that every fixture is still before kickoff"});
    kickoffAt=new Date(Math.min(...fixtures.map(f=>Date.parse(f.kickoff_time)))).toISOString();
    if(Date.now()>=Date.parse(kickoffAt))return res.status(409).json({error:"First kickoff has passed. New late picks are closed."});
  }
  if(!["open","locked"].includes(pred.status))return res.status(409).json({error:"Prediction changed; refresh"});
  const at=nowISO();
  if(late&&Date.parse(at)>=Date.parse(kickoffAt))return res.status(409).json({error:"First kickoff has passed"});
  if(!late&&pred.round&&(pred.metric?predictionDeadlinePassed(pred):entryDeadlinePassed(pred.round,pred.deadlineAt)))return res.status(409).json({error:"Deadline passed; refresh and explicitly approve late entries"});
  pred.votes=pred.votes||[];
  const results=[],added=[];
  for(const v of inputs){
    const managerId=v?.managerId,who=(s.managers||[]).find(m=>m.id===managerId);
    const raw=String(v?.text||v?.option||"").trim();
    let error=null,text=raw;
    if(!who||!raw||raw.length>280)error="Invalid manager or answer";
    else if(pred.metric&&!isFullyPaidFor(who,"fpl"))error="Paid FPL membership required";
    else if(pred.votes.some(x=>x.managerId===managerId))error="Existing pick preserved";
    else if(pred.answerType){text=canonicalPredictionAnswer(pred,raw);if(text===null)error="Invalid exact answer from eligible pool";}
    else{const opts=parsePredictionOptions(pred.options);if(opts.length){text=opts.find(o=>o.toLowerCase()===raw.toLowerCase());if(!text)error="Pick a listed option";}}
    if(error){results.push({managerId,status:"skipped",error});continue;}
    const vote={managerId,displayName:who.displayName,text,at,enteredByAdmin:true};
    if(late)Object.assign(vote,{adminLateApproved:true,adminLateKickoffAt:kickoffAt,adminLateReason:reason});
    pred.votes.push(vote);added.push(managerId);results.push({managerId,status:"saved"});
  }
  if(added.length){
    await persistStore();
    await logEvent("prediction_admin_votes",{id:pred.id,round:pred.round,managerIds:added,late,reason:late?reason:undefined,at,kickoffAt});
    await queueAdminBackup("prediction-admin-"+pred.id+"-"+Date.parse(at));
  }
  res.json({ok:true,results,message:"Saved "+added.length+" prediction(s). Existing picks unchanged.",prediction:predictionForViewer(pred,null)});
}
app.post("/api/admin/prediction/:id/vote-for",(req,res)=>recordCommissionerPredictions(req,res,true));
app.post("/api/admin/prediction/:id/votes-bulk",(req,res)=>recordCommissionerPredictions(req,res));

app.post("/api/admin/reconstruct-beef", async (req, res) => {
  if (!isAdminRequest(req)) return res.status(401).json({ error: "Unauthorized" });
  const { proposerId, opponentIds, category, stake, status } = req.body || {};
  const opp = Array.isArray(opponentIds) ? opponentIds.filter(Boolean) : (opponentIds ? [opponentIds] : []);
  if (!proposerId || !opp.length || !category) return res.status(400).json({ error: "proposer, opponent(s) and category required" });
  const s = await loadStore();
  const proposer = (s.managers || []).find(m => m.id === proposerId);
  if (!proposer) return res.status(404).json({ error: "Proposer not found" });
  const stakeAmt = Math.max(0, Math.floor(Number(stake) || 0));
  const st = ['proposed', 'accepted', 'settled'].includes(status) ? status : 'accepted';
  const currentGW = (s.settings.currentRound && s.settings.currentRound.fpl) || 1;
  const beef = {
    id: generateId("beef"),
    proposerId,
    proposerName: proposer.displayName,
    opponentIds: opp,
    participants: [proposerId, ...opp],
    category: String(category).trim(),
    stake: stakeAmt,
    status: st,
    paidFromWallet: false,
    at: nowISO(),
    paidBy: {},
    locked: st !== 'proposed',
    joinDeadline: currentGW,
    reconstructed: true,
    reconstructedByAdmin: true,
    autoSettle: !!BEEF_LOGIC_MAP[String(category).trim()]
  };
  s.beefs = s.beefs || [];
  s.beefs.push(beef);
  writeAtomicCollection('beefs', s.beefs);
  await persistStore();
  await logEvent("beef_reconstructed", { beefId: beef.id, proposerId, category: beef.category });
  res.json({ ok: true, beef, message: `Beef restored: ${proposer.displayName} vs ${opp.length} opponent(s).` });
});

app.post("/api/admin/prediction/:id/lock", async (req, res) => {
  if (!isAdminRequest(req)) return res.status(401).json({ error: "Unauthorized" });
  const s = await loadStore();
  const pred = getPredictionsList(s).find(p => p.id === req.params.id);
  if (!pred) return res.status(404).json({ error: "Prediction not found" });
  if (["settled","superseded"].includes(pred.status)) return res.status(400).json({ error: "Prediction is settled or superseded" });
  pred.status = "locked";
  pred.lockedAt = nowISO();
  await persistStore();
  await logEvent("prediction_locked", { id: pred.id });
  res.json({ ok: true, prediction: pred, message: "Locked. No more manager entries." });
});

app.post("/api/admin/prediction/:id/unlock", async (req, res) => {
  if (!isAdminRequest(req)) return res.status(401).json({ error: "Unauthorized" });
  const s = await loadStore();
  const pred = getPredictionsList(s).find(p => p.id === req.params.id);
  if (!pred) return res.status(404).json({ error: "Prediction not found" });
  if (["settled","superseded"].includes(pred.status)) return res.status(400).json({ error: "Prediction is settled or superseded" });
  if(pred.round&&entryDeadlinePassed(pred.round,pred.deadlineAt))return res.status(400).json({error:"Official deadline passed; cannot reopen."});
  pred.status = "open";
  pred.lockedAt = null;
  await persistStore();
  res.json({ ok: true, prediction: pred, message: "Reopened for entries." });
});

app.post("/api/admin/prediction/:id/settle", async (req, res) => {
  if (!isAdminRequest(req)) return res.status(401).json({ error: "Unauthorized" });
  const winnerIds = Array.isArray((req.body || {}).winnerIds) ? (req.body || {}).winnerIds.filter(Boolean) : [];
  const s = await loadStore();
  const pred = getPredictionsList(s).find(p => p.id === req.params.id);
  if (!pred) return res.status(404).json({ error: "Prediction not found" });
  if (["settled","superseded"].includes(pred.status)) return res.status(400).json({ error: "Prediction is settled or superseded" });
  const unique = [...new Set(winnerIds)];
  const pot = Math.max(0, Math.floor(Number(pred.prize) || 0));
  const share = unique.length ? Math.floor(pot / unique.length) : 0;
  let remainder = unique.length ? pot - share * unique.length : 0;
  const notificationBefore = notificationLedgerIds(s);
  pred.winners = [];
  unique.forEach((id, i) => {
    const amt = share + (i === 0 ? remainder : 0);
    const m = (s.managers || []).find(x => x.id === id);
    pred.winners.push({ managerId: id, displayName: m ? m.displayName : id, amount: amt });
    if (amt > 0) {
      s.ledger.push({
        id: generateId("ldg"),
        type: "prediction_win",
        managerId: id,
        competition: "fpl",
        round: (s.settings.currentRound && s.settings.currentRound.fpl) || null,
        amount: amt,
        note: `Prediction of the Week: ${pred.title} (split ${unique.length})`,
        at: nowISO()
      });
    }
  });
  pred.status = "settled";
  pred.settledAt = nowISO();
  pred.noWinner = unique.length === 0;
  await persistStore();
  await logEvent("prediction_settled", { id: pred.id, winners: unique, pot, noWinner: unique.length === 0 });
  if(!pred.round&&unique.length)queueNewLedgerNotice(s,notificationBefore,{kind:"prediction",key:pred.id,label:"PREDICTION: "+pred.title,audience:(pred.votes||[]).map(v=>v.managerId)},["prediction_win"]);
  else if(!pred.round)queueParticipantResult("prediction:"+pred.id,(pred.votes||[]).map(v=>v.managerId),pred.title,["No correct prediction. No prize credited."],"prediction");
  await queueAdminBackup("prediction-"+pred.id);
  const msg = unique.length
    ? `Settled. ₦${pot} split among ${unique.length} winner(s).`
    : `Settled with no winner. Prize not paid out.`;
  res.json({ ok: true, prediction: pred, message: msg });
});

// Manager requests payout from wallet to their bank (Paystack transfer)
const withdrawalInFlight=new Set();
const withdrawalApprovalInFlight=new Set();
function isPaidManagerForWithdrawal(s, managerId) {
  return (s.payments || []).some(p =>
    p.managerId === managerId && p.status === "confirmed" &&
    (p.competition === "fpl" || p.competition === "ucl")
  );
}
function isCommissionerWithdrawalRequest(req) {
  const mgr=getAuthenticatedManager(req);
  return !!(mgr && mgr.email && mgr.email.toLowerCase()===ADMIN_EMAIL.toLowerCase());
}
function findPendingApproval(s,id) {
  return (s.ledger || []).find(l => l.id === id &&
    l.type === "payout_requested" && l.transferStatus === "awaiting_approval");
}
function transferStatus(result){
  if(result?.uncertain)return "pending";
  const status=String(result?.data?.status||"").toLowerCase();
  if(result?.success&&status==="otp")return "otp_required";
  if(result?.success&&status==="success")return "success";
  // API/network rejection alone is not proof that funds did not move.
  // Keep the debit reserved until a provider verification or signed webhook.
  if(["failed","reversed","abandoned","rejected"].includes(status))return "pending";
  return "pending";
}
async function recordWithdrawalStatus(entry,status,manager,detail=""){
  if(entry.transferStatus==="success"&&status==="pending")return;
  if(entry.transferStatus==="failed"&&status==="pending")return;
  if(entry.transferStatus==="reversed"&&status!=="reversed")return;
  if((entry.transferStatus==="failed"||entry.transferStatus==="reversed")&&status==="success"){
    await queueAdminEvent("withdrawal:"+entry.id+":conflict","DLeague | Withdrawal status conflict",[
      "Reference: "+entry.transferReference,"Paystack now reports success after a failure/reversal. Manual reconciliation required."]);
    return;
  }
  const oldStatus=entry.transferStatus;
  entry.transferStatus=status;
  if(["success","failed","reversed"].includes(status)) delete entry.transferCode;
  entry.type=status==="success"?"payout_completed":"payout_requested";
  entry.note=status==="success"?"Verified Paystack withdrawal successful":status==="otp_required"?"Commissioner approved; Paystack OTP needed before funds are released":status==="pending"?"Paystack withdrawal pending verification — DO NOT pay manually":status==="reversed"?"Paystack withdrawal reversed — admin review required":"Paystack withdrawal failed — admin review required";
  entry.transferUpdatedAt=nowISO();
  if(["failed","reversed"].includes(status)){
    const s=getStore();
    if(!(s.ledger||[]).some(l=>l.relatedWithdrawalId===entry.id&&l.type==="payout_reversal")){
      const gross=-Number(entry.amount);
      if(Number.isFinite(gross)&&gross>0){
        s.ledger.push({id:generateId("ldg"),type:"payout_reversal",managerId:entry.managerId,
          amount:gross,relatedWithdrawalId:entry.id,at:nowISO(),
          note:"Verified Paystack "+status+" — reserved wallet balance restored once"});
      }
    }
  }
  await persistStore();
  await queueAdminEvent("withdrawal:"+entry.id+":"+status,"DLeague | Withdrawal "+status,["Manager: "+(manager?.displayName||entry.managerId),"Bank amount: "+notificationMoney(entry.bankAmount||Math.abs(entry.amount||0)),"Reference: "+(entry.transferReference||entry.id),entry.note,detail].filter(Boolean),true);
}
app.post("/api/wallet/request-payout", async (req, res) => {
  const mgr=getAuthenticatedManager(req);
  if(!mgr)return res.status(401).json({error:"Login required"});
  if(withdrawalInFlight.has(mgr.id))return res.status(409).json({error:"A withdrawal is already being processed."});
  withdrawalInFlight.add(mgr.id);
  try{
    const amountToBank=Number(req.body?.amount),clientFee=Number(req.body?.fee);
    const gross=amountToBank+clientFee;
    const fee=gross>=5000?150:50;
    const fail=async(error)=>{
      await queueAdminEvent("withdrawal-rejected:"+generateId("attempt"),"DLeague | Withdrawal rejected",["Manager: "+mgr.displayName,"Requested amount: "+(Number.isFinite(amountToBank)?notificationMoney(amountToBank):"invalid"),error]);
      return res.status(400).json({error});
    };
    if(!Number.isFinite(amountToBank)||amountToBank<=0||!Number.isFinite(gross)||clientFee!==fee)return fail("Invalid withdrawal amount or fee.");
    const s=await loadStore();
    if(!isPaidManagerForWithdrawal(s,mgr.id))return fail("Only paid FPL or UCL managers may withdraw.");
    if(gross>getWalletBalance(mgr.id))return fail("Insufficient wallet balance.");
    if(!mgr.payoutDetails)return fail("No bank details saved.");
    if((s.ledger||[]).some(l=>l.managerId===mgr.id&&l.type==="payout_requested"&&["pending","awaiting_approval","otp_required","otp_finalizing"].includes(l.transferStatus)))return fail("You already have a withdrawal awaiting approval or provider confirmation.");
    const id=generateId("ldg"),reference="DL-PAYOUT-"+crypto.randomBytes(12).toString("hex");
    const entry={id,type:"payout_requested",managerId:mgr.id,amount:-gross,bankAmount:amountToBank,fee,transferReference:reference,transferStatus:"awaiting_approval",note:"Wallet balance reserved — awaiting commissioner approval; no bank transfer initiated",at:nowISO(),payoutDetails:mgr.payoutDetails};
    s.ledger.push(entry);
    await persistStore();
    if(!db||!JSON.parse(db.prepare("SELECT value FROM store WHERE key = 'ledger'").get()?.value||"[]").some(l=>l.id===id)){
      return res.status(503).json({error:"Withdrawal reserve not persisted. No bank transfer initiated; contact admin."});
    }
    await queueAdminEvent("withdrawal:"+id+":requested","DLeague | Withdrawal approval required",["Manager: "+mgr.displayName,"Bank amount: "+notificationMoney(amountToBank),"Reference: "+reference,"Wallet debit reserved. NO Paystack transfer initiated. Review in Admin Cockpit."],true);
    await logEvent("withdrawal_approval_requested",{managerId:mgr.id,withdrawalId:id,bankAmount:amountToBank});
    return res.json({ok:true,requested:amountToBank,fee,totalDeducted:gross,newBalance:getWalletBalance(mgr.id),status:"awaiting_approval",message:"Withdrawal request submitted. The commissioner must approve it before any bank transfer can begin."});
  }catch(e){console.error("[withdrawal]",String(e.message).slice(0,150));return res.status(503).json({error:"Withdrawal could not be confirmed. Check the wallet and contact admin before retrying."});}
  finally{withdrawalInFlight.delete(mgr.id);}
});


/** Commissioner-only payout decision. Requests cannot bypass this approval step. */
app.post("/api/admin/withdrawals/:id/approve", async (req,res) => {
  if(!isCommissionerWithdrawalRequest(req))return res.status(401).json({error:"Commissioner login required"});
  const id=String(req.params.id || "");
  if(!id || id.length>150)return res.status(400).json({error:"Invalid withdrawal ID"});
  if(withdrawalApprovalInFlight.has(id))return res.status(409).json({error:"This withdrawal is already being reviewed"});
  withdrawalApprovalInFlight.add(id);
  try {
    const s=await loadStore(),entry=findPendingApproval(s,id);
    if(!entry)return res.status(409).json({error:"Withdrawal is not awaiting approval (or has already been decided)"});
    const mgr=s.managers.find(m=>m.id===entry.managerId);
    if(!mgr || !isPaidManagerForWithdrawal(s,entry.managerId))return res.status(409).json({error:"Manager is not paid and eligible. Reject this request."});
    if(!entry.payoutDetails || entry.payoutDetails!==mgr.payoutDetails)return res.status(409).json({error:"Bank details changed since request. Reject and ask manager to request again."});
    if(OUTGOING_TRANSFERS_PAUSED)return res.status(423).json({error:"Outgoing transfers are temporarily paused for security. Your payout request remains awaiting commissioner approval."});
    if(!PAYSTACK_SECRET)return res.status(503).json({error:"Paystack is unavailable. No transfer initiated."});
    if(!(Number(entry.bankAmount)>0) || !(Number(entry.fee)>=0) ||
       Number(entry.amount)!==-(Number(entry.bankAmount)+Number(entry.fee)))
      return res.status(409).json({error:"Withdrawal amount does not reconcile; reject and investigate."});
    // Verify real funds with Paystack BEFORE consuming commissioner approval.
    // The amount is in kobo. Keep a modest margin for Paystack's provider fees.
    const balances = await safeFetchJSON("https://api.paystack.co/balance", 7000,
      { Authorization: "Bearer " + PAYSTACK_SECRET });
    const ngn = Array.isArray(balances?.data)
      ? balances.data.find(row => String(row.currency).toUpperCase() === "NGN") : null;
    const availableKobo = Number(ngn?.balance);
    if(!Number.isFinite(availableKobo))
      return res.status(503).json({error:"Cannot verify live Paystack transfer balance. No transfer initiated; retry after checking Paystack Dashboard."});
    if(availableKobo < Math.ceil((Number(entry.bankAmount) + 200) * 100))
      return res.status(409).json({error:"Paystack balance is insufficient for this transfer and provider fees. Top up the Paystack Balance, confirm it is available, then approve this request."});
    entry.transferStatus="pending";
    entry.approvedAt=nowISO();
    entry.approvedBy=ADMIN_EMAIL;
    entry.note="Commissioner approved; Paystack transfer awaiting verification";
    await persistStore();
    const saved=db && JSON.parse(db.prepare("SELECT value FROM store WHERE key = 'ledger'").get()?.value || "[]").find(l=>l.id===id);
    if(!saved || saved.transferStatus!=="pending" || saved.approvedBy!==ADMIN_EMAIL)
      return res.status(503).json({error:"Approval not durably saved. No transfer initiated. Investigate before retrying."});
    await logEvent("withdrawal_approved",{managerId:mgr.id,withdrawalId:id,amount:entry.bankAmount});
    await queueAdminEvent("withdrawal:"+id+":approved","DLeague | Withdrawal approved",["Manager: "+mgr.displayName,"Bank amount: "+notificationMoney(entry.bankAmount),"Reference: "+entry.transferReference,"Commissioner approved. Initiating Paystack transfer."],true);
    const result=await initiateTransfer(mgr.id,Number(entry.bankAmount),"Commissioner-approved wallet withdrawal",entry.transferReference);
    const current=(await loadStore()).ledger.find(l=>l.id===id)||entry;
    if(current.transferStatus==="pending") {
      if(result?.success && String(result.data?.status||"").toLowerCase()==="otp") {
        const code=String(result.data?.transfer_code||"");
        if(/^TRF_[A-Za-z0-9_-]{5,100}$/.test(code)) {
          current.transferCode=code;
          current.otpRequestedAt=nowISO();
          await recordWithdrawalStatus(current,"otp_required",mgr);
        } else {
          current.note="Paystack requested OTP but gave no usable transfer code; contact Paystack before continuing.";
          await persistStore();
        }
      } else await recordWithdrawalStatus(current,transferStatus(result),mgr);
    }
    return res.json({ok:true,status:current.transferStatus,message:current.transferStatus==="otp_required"?"Commissioner approval saved. Paystack has requested OTP. Finalize this specific transfer in the Admin Cockpit.":current.transferStatus==="success"?"Paystack confirmed withdrawal.":current.transferStatus==="pending"?"Transfer initiated; awaiting Paystack verification. Do not pay again.":"Transfer could not be confirmed; review before manual payout."});
  } catch(e) {
    console.error("[withdrawal-approval]",String(e.message).slice(0,150));
    return res.status(503).json({error:"Approval could not be confirmed. Check Paystack and ledger before retrying."});
  } finally {withdrawalApprovalInFlight.delete(id);}
});

// A SECOND, distinct commissioner action is required when Paystack's
// transfer API responds with status "otp". Never send/log/retain the OTP itself.
// A timeout is treated as an uncertain outcome, not a failed withdrawal.
app.post("/api/admin/withdrawals/:id/finalize-otp", async (req,res) => {
  if(!isCommissionerWithdrawalRequest(req))return res.status(401).json({error:"Commissioner login required"});
  if(OUTGOING_TRANSFERS_PAUSED)return res.status(423).json({error:"Outgoing transfers are paused; OTP finalization is unavailable."});
  const id=String(req.params.id||"");
  const otp=String(req.body?.otp||"").trim();
  if(!/^\d{4,8}$/.test(otp))return res.status(400).json({error:"Enter the Paystack OTP sent to your registered business contact."});
  if(withdrawalApprovalInFlight.has(id))return res.status(409).json({error:"This withdrawal is already being processed."});
  withdrawalApprovalInFlight.add(id);
  try {
    const s=await loadStore();
    const entry=(s.ledger||[]).find(l=>l.id===id&&l.type==="payout_requested"&&l.transferStatus==="otp_required");
    if(!entry)return res.status(409).json({error:"This transfer is not waiting for Paystack OTP. Refresh the payout list; do not initiate another transfer."});
    if(!entry.transferCode || !entry.approvedAt || entry.approvedBy!==ADMIN_EMAIL)
      return res.status(409).json({error:"Missing verified commissioner approval or Paystack transfer code."});
    const mgr=s.managers.find(m=>m.id===entry.managerId);
    if(!mgr || !isPaidManagerForWithdrawal(s,mgr.id) || entry.payoutDetails!==mgr.payoutDetails)
      return res.status(409).json({error:"Manager eligibility or payout details changed. Contact administrator."});
    if(Number(entry.otpAttempts||0)>=5)
      return res.status(423).json({error:"Too many OTP attempts. Contact Paystack to review this transfer."});
    const original=await safeFetchJSON("https://api.paystack.co/transfer/verify/"+encodeURIComponent(entry.transferReference),7000,{Authorization:"Bearer "+PAYSTACK_SECRET});
    const live=original?.data;
    if(live && (String(live.reference)!==String(entry.transferReference) ||
      Number(live.amount)!==Math.round(Number(entry.bankAmount)*100)))
      return res.status(409).json({error:"Paystack transfer details do not match the approved request. Escalate to Paystack."});
    if(["success","pending","failed","reversed"].includes(String(live?.status||"").toLowerCase())){
      const finalStatus=String(live.status).toLowerCase();
      await recordWithdrawalStatus(entry,finalStatus,mgr);
      return res.json({ok:true,status:finalStatus,message:"Paystack already reports this transfer as "+finalStatus+". No OTP was submitted."});
    }
    entry.otpAttempts=Number(entry.otpAttempts||0)+1;
    entry.otpLastAttemptAt=nowISO();
    entry.transferStatus="otp_finalizing";
    entry.note="OTP finalization in progress — never retry or initiate another payout until Paystack status is verified.";
    await persistStore();
    const body=JSON.stringify({transfer_code:entry.transferCode,otp});
    const result=await new Promise(resolve=>{
      const request=https.request({hostname:"api.paystack.co",path:"/transfer/finalize_transfer",method:"POST",
        headers:{Authorization:"Bearer "+PAYSTACK_SECRET,"Content-Type":"application/json","Content-Length":Buffer.byteLength(body)}},response=>{
        let raw="";
        response.on("data",chunk=>{if(raw.length<20000)raw+=chunk;});
        response.on("end",()=>{try{resolve({httpStatus:response.statusCode,body:JSON.parse(raw),uncertain:false});}
          catch{resolve({httpStatus:response.statusCode,uncertain:true});}});
      });
      request.on("error",()=>resolve({uncertain:true}));
      request.setTimeout(15000,()=>request.destroy(new Error("OTP finalization timeout")));
      request.write(body);request.end();
    });
    // Definitive rejection keeps the same Paystack transfer available for
    // another OTP attempt. Unknown outcomes must NOT be retried blindly.
    if(!result.uncertain && (!result.body?.status || Number(result.httpStatus)>=400)){
      entry.transferStatus="otp_required";
      entry.note="Paystack rejected OTP; another commissioner OTP may be entered for the SAME transfer.";
      await persistStore();
      await logEvent("transfer_otp_rejected",{withdrawalId:id,attempt:entry.otpAttempts});
      return res.status(400).json({error:"Paystack did not accept that OTP. Check the code; do not request a second withdrawal."});
    }
    if(result.uncertain){
      // Do not release the OTP lock after network uncertainty; wait for
      // provider verification/webhook or manual reconciliation.
      return res.status(503).json({error:"Paystack OTP result is uncertain. Transfer is locked for verification; do not retry or create another payout."});
    }
    // Successful finalize API responses may still require asynchronous
    // provider settlement. If Paystack is still asking for OTP, preserve
    // the code and do not lose the ability to finalize this same transfer.
    if(String(result.body?.data?.status||"").toLowerCase()==="otp"){
      entry.transferStatus="otp_required";
      await persistStore();
      return res.status(409).json({error:"Paystack still requires OTP for this transfer. Confirm the OTP and try again without creating another withdrawal."});
    }
    entry.otpFinalizedAt=nowISO();
    entry.transferStatus="pending";
    entry.note="OTP submitted; Paystack transfer awaiting independent verification — DO NOT pay again";
    delete entry.transferCode;
    await persistStore();
    const check=await safeFetchJSON("https://api.paystack.co/transfer/verify/"+encodeURIComponent(entry.transferReference),7000,{Authorization:"Bearer "+PAYSTACK_SECRET});
    if(check?.data?.reference===entry.transferReference &&
      Number(check.data.amount)===Math.round(Number(entry.bankAmount)*100) &&
      ["success","failed","reversed"].includes(String(check.data.status).toLowerCase())){
      await recordWithdrawalStatus(entry,String(check.data.status).toLowerCase(),mgr);
    }
    await logEvent("transfer_otp_submitted",{withdrawalId:id,finalStatus:entry.transferStatus});
    return res.json({ok:true,status:entry.transferStatus,message:entry.transferStatus==="success"?"Paystack verified the transfer was successful.":"OTP submitted. Transfer is awaiting final Paystack verification; do not initiate another transfer."});
  }catch(err){
    console.error("[transfer-otp] Review required:",String(err.message||err).slice(0,100));
    return res.status(503).json({error:"OTP finalization was not confirmed. Inspect Paystack transfer status before taking any other action."});
  }finally{withdrawalApprovalInFlight.delete(id);}
});

app.post("/api/admin/withdrawals/:id/reject", async (req,res) => {
  if(!isCommissionerWithdrawalRequest(req))return res.status(401).json({error:"Commissioner login required"});
  const id=String(req.params.id || "");
  if(!id || id.length>150)return res.status(400).json({error:"Invalid withdrawal ID"});
  if(withdrawalApprovalInFlight.has(id))return res.status(409).json({error:"This withdrawal is already being reviewed"});
  withdrawalApprovalInFlight.add(id);
  try {
    const s=await loadStore(),entry=findPendingApproval(s,id);
    if(!entry)return res.status(409).json({error:"Withdrawal is not awaiting approval (or has already been decided)"});
    const gross=-Number(entry.amount);
    if(!(gross>0) || !Number.isFinite(gross))return res.status(409).json({error:"Invalid reserved debit. Manual audit required."});
    const reason=String(req.body?.reason || "Commissioner rejected withdrawal").trim().slice(0,220);
    entry.transferStatus="rejected";
    entry.rejectedAt=nowISO();
    entry.rejectedBy=ADMIN_EMAIL;
    entry.note="Commissioner rejected before bank transfer: "+reason;
    const reversalId=generateId("ldg");
    s.ledger.push({id:reversalId,type:"payout_reversal",managerId:entry.managerId,amount:gross,relatedWithdrawalId:id,note:"Wallet reservation released — "+reason,at:nowISO()});
    await persistStore();
    const saved=db && JSON.parse(db.prepare("SELECT value FROM store WHERE key = 'ledger'").get()?.value || "[]");
    if(!saved || !saved.some(l=>l.id===id&&l.transferStatus==="rejected") || !saved.some(l=>l.id===reversalId))
      return res.status(503).json({error:"Rejection persistence not verified. Check ledger before retrying."});
    await logEvent("withdrawal_rejected_by_admin",{managerId:entry.managerId,withdrawalId:id,reversalId});
    await queueAdminEvent("withdrawal:"+id+":rejected","DLeague | Withdrawal rejected",["Manager: "+(s.managers.find(m=>m.id===entry.managerId)?.displayName||entry.managerId),"Amount restored: "+notificationMoney(gross),"Reason: "+reason,"No bank transfer initiated."],true);
    return res.json({ok:true,status:"rejected",message:"Withdrawal rejected; reserved wallet balance restored."});
  } catch(e) {
    console.error("[withdrawal-rejection]",String(e.message).slice(0,150));
    return res.status(503).json({error:"Rejection could not be confirmed. Inspect ledger before retrying."});
  } finally {withdrawalApprovalInFlight.delete(id);}
});

// Proxy list of Nigerian banks from Paystack (for accurate codes in local forms)
// Always attempt fetch (bank list works without secret in most cases)
app.get("/api/paystack/banks", async (req, res) => {
  const options = {
    hostname: "api.paystack.co",
    path: "/bank?country=NG",
    method: "GET",
    headers: PAYSTACK_SECRET ? {
      Authorization: `Bearer ${PAYSTACK_SECRET}`
    } : {}
  };
  const reqPay = https.request(options, (pres) => {
    let data = "";
    pres.on("data", c => data += c);
    pres.on("end", () => {
      try {
        const body = JSON.parse(data);
        const banks = (body.data || []).map(b => ({ name: b.name, code: b.code }));
        res.json({ banks: banks.length ? banks : [] });
      } catch (e) {
        res.json({ banks: [] });
      }
    });
  });
  reqPay.on("error", () => res.json({ banks: [] }));
  reqPay.end();
});

// Manager updates own bank details for payouts (incl international)
app.post("/api/manager/update-payout", async (req, res) => {
  const mgr = getAuthenticatedManager(req);
  if (!mgr) return res.status(401).json({ error: "Login required" });
  const { payoutDetails } = req.body || {};
  if (!payoutDetails) return res.status(400).json({ error: "Bank details required" });

  const s = await loadStore();
  const dbMgr = s.managers.find(m => m.id === mgr.id);
  if (!dbMgr) return res.status(404).json({ error: "Manager not found" });

  dbMgr.payoutDetails = payoutDetails;
  await persistStore();
  await logEvent("payout_details_updated", { managerId: mgr.id });

  res.json({ ok: true, message: "Bank details updated. Paystack will auto-create recipient for settlements." });
});

// Lightweight self-update for persona (5-min extension for persistence)
app.post("/api/manager/update-persona", async (req, res) => {
  const mgr = getAuthenticatedManager(req);
  if (!mgr) return res.status(401).json({ error: "Login required" });
  const { persona } = req.body || {};
  if (!persona) return res.status(400).json({ error: "persona required" });

  const s = await loadStore();
  const dbMgr = s.managers.find(m => m.id === mgr.id);
  if (!dbMgr) return res.status(404).json({ error: "Manager not found" });

  dbMgr.persona = persona;
  await persistStore();
  await logEvent("persona_updated", { managerId: mgr.id, persona });

  res.json({ ok: true, message: "Persona saved." });
});

app.post("/api/sponsor", async (req, res) => {
  const mgr = getAuthenticatedManager(req);
  if (!mgr) return res.status(401).json({ error: "Login required" });
  const { sponsorName, target, amount:rawAmount } = req.body || {};
  if (target === "prediction-week" && PREDICTIONS_DISABLED) {
    return res.status(423).json({ error: "Prediction sponsorship has been suspended." });
  }
  const amount=Number(rawAmount);
  if (!sponsorTargetValid(target)||!Number.isSafeInteger(amount)||amount<=0) return res.status(400).json({ error: "Invalid sponsor data" });
  const s = await loadStore();
  const bound=await bindSponsor(s,target);
  if(!bound)return res.status(400).json({error:"No eligible award round or open prediction"});
  const balance = getWalletBalance(mgr.id);
  if (balance < amount) {
    return res.json({ ok: false, needPaystack: true });
  }
  s.ledger.push({
    id: generateId("ldg"),
    type: "sponsor_wallet",
    managerId: mgr.id,
    amount: -amount,
    note: `Sponsored ${target} by ${sponsorName || mgr.displayName} (wallet)`,
    at: nowISO()
  });
  s.sponsorships = s.sponsorships || [];
  const sponsorRow={id:generateId("sp"),sponsor:sponsorName||mgr.displayName,sponsorManagerId:mgr.id,amount,target,round:bound.round,predictionId:bound.predictionId||null,status:"active",at:nowISO()};
  s.sponsorships.push(sponsorRow);
  // Immediate house cut 60/40 to 1st/2nd runner-up pots for wallet sponsors/awards too (reflects on pay)
  const sponsorAmtW = Number(amount) || 0;
  const sponsorCutW = Math.floor(sponsorAmtW * 0.1);
  sponsorRow.netAmount=sponsorAmtW-sponsorCutW;
  if (sponsorCutW > 0) {
    const sfW = Math.floor(sponsorCutW * 0.5);
    const ssW = Math.floor(sponsorCutW * 0.3);
    const shW = sponsorCutW - sfW - ssW;
    s.settings.firstRunnerUpPot = (s.settings.firstRunnerUpPot || 0) + sfW;
    s.settings.secondRunnerUpPot = (s.settings.secondRunnerUpPot || 0) + ssW;
    s.settings.houseFplAdmin=(s.settings.houseFplAdmin||0)+shW;
    s.ledger.push({
      id: generateId("ldg"),
      type: "runner_up_fund",
      managerId: "system",
      amount: -sponsorCutW,
      note: `10% house cut 60/40 from sponsor "${target}" (wallet)`,
      at: nowISO()
    });
    writeAtomicCollection('settings', s.settings);
  }
  if(target==="prediction-week"){
    const pred=getPredictionsList(s).find(p=>p.id===bound.predictionId&&p.status!=="settled");
    if(pred){pred.prize=Number(pred.prize||0)+sponsorRow.netAmount;sponsorRow.status="allocated";}
    else sponsorRow.status="needs_review";
  }

  writeAtomicSidecar(s);
  writeAtomicCollection('sponsorships', s.sponsorships);
  writeAtomicCollection('ledger', s.ledger);
  await persistStore();

  if(sponsorRow.status!=="needs_review")queueCommunityNotice("sponsor:"+sponsorRow.id,"Sponsored award: "+target,[sponsorRow.sponsor+" sponsored "+target+".","Contribution: "+notificationMoney(amount)+" | Prize addition: "+notificationMoney(sponsorRow.netAmount),bound.round?"FPL GW"+bound.round:"Prediction of the Week"],"#prediction-week");

  res.json({ ok: true });
});

// Manager submits a complaint / issue (visible to admin in events + overview)
app.post("/api/manager/complaint", async (req, res) => {
  const mgr = getAuthenticatedManager(req);
  if (!mgr) return res.status(401).json({ error: "Login required" });

  const { title, description, relatedRound } = req.body || {};
  if (!title || !description) return res.status(400).json({ error: "title and description required" });

  const s = await loadStore();
  const complaint = {
    id: generateId("cmp"),
    managerId: mgr.id,
    email: mgr.email,
    displayName: mgr.displayName,
    title: String(title).slice(0, 200),
    description: String(description).slice(0, 2000),
    relatedRound: relatedRound || null,
    at: nowISO(),
    status: 'open'
  };
  s.complaints = s.complaints || [];
  s.complaints.unshift(complaint); // newest first
  await logEvent("complaint_submitted", { managerId: mgr.id, email: mgr.email, title: complaint.title, id: complaint.id });
  await persistStore();
  res.json({ ok: true, complaintId: complaint.id, message: "Complaint received. The commissioner will review it." });
});

// Server-persisted personal beefs (critical for not losing user data on restarts)
app.post("/api/beef/propose", async (req, res) => {
  const mgr = getAuthenticatedManager(req);
  if (!mgr) return res.status(401).json({ error: "Login required" });

  const { opponentIds, category, stake, paidFromWallet, joinDeadline } = req.body || {};
  if (!opponentIds || !category || !stake) return res.status(400).json({ error: "opponentIds, category, stake required" });

  const s = await loadStore();
  const opponentList=[...new Set(Array.isArray(opponentIds)?opponentIds:[opponentIds])].filter(id=>id!==mgr.id&&getEligibleManagers("fpl").some(m=>m.id===id));
  if(!opponentList.length)return res.status(400).json({error:"Choose an eligible opponent."});
  const currentGW = (s.settings.currentRound && s.settings.currentRound.fpl) || null;
  if(!fplEvents.length)fplEvents=(await safeFetchJSON(FPL_BASE+"/bootstrap-static/"))?.events||[];
  const target=joinDeadline?fplEvents.find(e=>e.id===Number(joinDeadline)):nextOpenEvent();
  if(!target||entryDeadlinePassed(target.id,target.deadline_time))return res.status(400).json({error:"Choose an upcoming gameweek before its official deadline."});
  if(!Number.isSafeInteger(Number(stake))||Number(stake)<=0||!isFullyPaidFor(mgr,"fpl"))return res.status(400).json({error:"Valid stake and paid FPL membership required."});
  if(paidFromWallet&&getWalletBalance(mgr.id)<Number(stake))return res.status(400).json({error:"Insufficient wallet funds."});
  const beef = {
    id: generateId("beef"),
    proposerId: mgr.id,
    proposerName: mgr.displayName,
    opponentIds: opponentList,
    participants: [mgr.id, ...opponentList],
    category,
    stake: Number(stake),
    status: "proposed",
    paidFromWallet: !!paidFromWallet,
    at: nowISO(),
    paidBy: {},
    locked: false,
    deadlineAt:target.deadline_time,
    joinDeadline: target.id,  // default to next/upcoming GW after current finalized (not concluded)
    lockedAt: null,
    autoSettle: !!BEEF_LOGIC_MAP[category]  // only preset logic categories auto-settle; user custom categories stay manual to prevent wrong auto-settlement
  };
  if (paidFromWallet) {
    const paidAmt = Number(stake);
    s.ledger.push({id:generateId("ldg"),type:"beef_stake_wallet",managerId:mgr.id,amount:-paidAmt,note:"Beef stake from wallet for "+category,at:nowISO()});
    beef.paidBy[mgr.id] = { amount: paidAmt, ref: 'wallet', paidAt: nowISO() };
    beef.totalStaked = paidAmt;
    const cut = Math.floor(paidAmt * 0.1);
    const first = Math.floor(cut * 0.5);
    const second = Math.floor(cut * 0.3);
    const house = cut - first - second;
    s.settings.firstRunnerUpPot = (s.settings.firstRunnerUpPot || 0) + first;
    s.settings.secondRunnerUpPot = (s.settings.secondRunnerUpPot || 0) + second;
    s.settings.houseFplAdmin = (s.settings.houseFplAdmin || 0) + house;
    s.ledger.push({
      id: generateId("ldg"),
      type: "runner_up_fund",
      managerId: "system",
      amount: -cut,
      note: `House cut 50/30/20 (20% house) from beef stake (wallet) for "${category}"`,
      at: nowISO()
    });
    beef.prizePot = paidAmt - cut;
  }
  s.beefs = s.beefs || [];
  s.beefs.push(beef);
  await logEvent("beef_proposed", { beefId: beef.id, proposer: mgr.email, stake: beef.stake, category });
  writeAtomicSidecar(s);
  writeAtomicCollection('beefs', s.beefs);
  writeAtomicCollection('ledger', s.ledger);
  writeAtomicCollection('settings', s.settings || {});
  await persistStore();

  const names=beef.opponentIds.map(id=>s.managers.find(m=>m.id===id)?.displayName||"Manager").join(", ");
  queueCommunityNotice("beef-created:"+beef.id,"New beef: "+beef.category,[beef.proposerName+" challenged "+names+".","Stake: "+notificationMoney(beef.stake)+" | GW"+beef.joinDeadline,"Join before the official FPL deadline. Log in, open the challenge and pay your stake."],"/?beef="+encodeURIComponent(beef.id));

  res.json({ ok: true, beef });
});

app.post("/api/beef/pay-stake", async (req, res) => {
  const mgr = getAuthenticatedManager(req);
  if (!mgr) return res.status(401).json({ error: "Login required" });
  const { beefId } = req.body || {};
  if (!beefId) return res.status(400).json({ error: "beefId required" });
  const s = await loadStore();
  const beef = (s.beefs || []).find(b => b.id === beefId);
  if (!beef) return res.status(404).json({ error: "Beef not found" });
  if (beef.locked||entryDeadlinePassed(beef.joinDeadline,beef.deadlineAt)||!["proposed","accepted"].includes(beef.status)) return res.status(400).json({ error: "Beef is locked" });
  const parts = beef.participants || [beef.proposerId, ...(beef.opponentIds || [])];
  if (!parts.includes(mgr.id)) return res.status(403).json({ error: "Not a participant" });
  beef.paidBy = beef.paidBy || {};
  if (beef.paidBy[mgr.id]) {
    return res.json({ ok: true, alreadyPaid: true, message: "Stake already paid." });
  }
  const paidAmt = Number(beef.stake) || 0;
  if (paidAmt <= 0) return res.status(400).json({ error: "Invalid stake" });
  const balance = getWalletBalance(mgr.id);
  if (balance < paidAmt) {
    return res.status(400).json({ error: `Wallet ₦${balance.toLocaleString()} is less than stake ₦${paidAmt.toLocaleString()}` });
  }
  const ref = `WALLET-BEEF-${Date.now()}-${mgr.id.slice(-6)}`;
  s.ledger.push({
    id: generateId("ldg"),
    type: "beef_stake_wallet",
    managerId: mgr.id,
    amount: -paidAmt,
    note: `Beef stake from wallet for "${beef.category}"`,
    at: nowISO()
  });
  s.payments.push({
    id: generateId("pay"),
    managerId: mgr.id,
    type: "beef_stake",
    beefId: beef.id,
    amount: paidAmt,
    reference: ref,
    status: "confirmed",
    confirmedAt: nowISO(),
    paystackData: { wallet: true }
  });
  beef.paidBy[mgr.id] = { amount: paidAmt, ref, paidAt: nowISO() };
  beef.stakePaid = true;
  beef.stakePaymentRef = ref;
  beef.totalStaked = (beef.totalStaked || 0) + paidAmt;
  const cut = Math.floor(paidAmt * 0.1);
  const first = Math.floor(cut * 0.5);
  const second = Math.floor(cut * 0.3);
  const house = cut - first - second;
  s.settings.firstRunnerUpPot = (s.settings.firstRunnerUpPot || 0) + first;
  s.settings.secondRunnerUpPot = (s.settings.secondRunnerUpPot || 0) + second;
  s.settings.houseFplAdmin = (s.settings.houseFplAdmin || 0) + house;
  s.ledger.push({
    id: generateId("ldg"),
    type: "runner_up_fund",
    managerId: "system",
    amount: -cut,
    note: `House cut 50/30/20 from beef stake (wallet) for "${beef.category}"`,
    at: nowISO()
  });
  beef.prizePot = (beef.prizePot || 0) + (paidAmt - cut);
  writeAtomicCollection('beefs', s.beefs);
  writeAtomicCollection('ledger', s.ledger);
  writeAtomicCollection('payments', s.payments);
  writeAtomicCollection('settings', s.settings);
  await persistStore();
  res.json({ ok: true, message: `₦${paidAmt.toLocaleString()} paid from wallet.`, wallet: getWalletBalance(mgr.id) });
});

app.post("/api/beef/accept", async (req, res) => {
  const mgr = getAuthenticatedManager(req);
  if (!mgr) return res.status(401).json({ error: "Login required" });

  const { beefId } = req.body || {};
  const s = await loadStore();
  const beef = (s.beefs || []).find(b => b.id === beefId);
  if (!beef) return res.status(404).json({ error: "Beef not found" });
  if (beef.status !== "proposed") return res.status(400).json({ error: "Beef not in proposed state" });
  if(![beef.proposerId,...(beef.opponentIds||[]),...(beef.participants||[])].includes(mgr.id))return res.status(403).json({error:"Join the beef first."});
  if (beef.locked||entryDeadlinePassed(beef.joinDeadline,beef.deadlineAt)) {
    return res.status(400).json({ error: "This beef is locked. Accepts not allowed." });
  }

  beef.status = "accepted";
  beef.acceptedBy = mgr.id;
  beef.acceptedAt = nowISO();
  await logEvent("beef_accepted", { beefId, accepter: mgr.email });
  writeAtomicCollection('beefs', s.beefs || []);
  writeAtomicSidecar(s);
  await persistStore();

  // Notify proposer
  const s2 = await loadStore();
  const proposer = s2.managers.find(m => m.id === beef.proposerId);
  if (proposer && proposer.email) {
    const text = `Hi ${proposer.displayName},\n\n${mgr.displayName} has accepted your beef challenge "${beef.category}" for ₦${beef.stake}!\n\nCheck the app for details and settlement after the round.`;
    await sendEmail(proposer.email, 'Beef Accepted - D League', text);
  }

  res.json({ ok: true, beef });
});

app.post("/api/beef/decline", async (req, res) => {
  const mgr = getAuthenticatedManager(req);
  if (!mgr) return res.status(401).json({ error: "Login required" });

  const { beefId } = req.body || {};
  const s = await loadStore();
  const beef = (s.beefs || []).find(b => b.id === beefId);
  if (!beef) return res.status(404).json({ error: "Beef not found" });
  if (beef.status !== "proposed") return res.status(400).json({ error: "Beef not in proposed state" });

  if (!beef.opponentIds.includes(mgr.id)) {
    return res.status(403).json({ error: "Only an opponent can decline this beef" });
  }

  beef.status = "declined";
  beef.declinedBy = mgr.id;
  beef.declinedAt = nowISO();
  await logEvent("beef_declined", { beefId, decliner: mgr.email });
  writeAtomicCollection('beefs', s.beefs || []);
  writeAtomicSidecar(s);
  await persistStore();

  // Notify proposer
  const s2 = await loadStore();
  const proposer = s2.managers.find(m => m.id === beef.proposerId);
  if (proposer && proposer.email) {
    const text = `Hi ${proposer.displayName},\n\n${mgr.displayName} has declined your beef challenge "${beef.category}" for ₦${beef.stake}.`;
    await sendEmail(proposer.email, 'Beef Declined - D League', text);
  }

  res.json({ ok: true, beef });
});

app.post("/api/beef/request-join", async (req, res) => {
  const mgr = getAuthenticatedManager(req);
  if (!mgr) return res.status(401).json({ error: "Login required" });

  const { beefId } = req.body || {};
  const s = await loadStore();
  const beef = (s.beefs || []).find(b => b.id === beefId);
  if(!beef||!['accepted','proposed'].includes(beef.status))return res.status(400).json({error:'Beef is closed'});
  if(!isFullyPaidFor(mgr,'fpl'))return res.status(403).json({error:'Paid FPL membership required'});
  if (beef.locked||entryDeadlinePassed(beef.joinDeadline,beef.deadlineAt)) {
    return res.status(400).json({ error: "Official deadline passed. No new joins allowed." });
  }
  const currentGW = (s.settings.currentRound && s.settings.currentRound.fpl) || 0;
  if (beef.joinDeadline && currentGW > beef.joinDeadline) {
    return res.status(400).json({ error: "Join deadline has passed for this beef (before FPL GW lock)." });
  }

  const currentParts = beef.participants || [beef.proposerId, ...(beef.opponentIds || [])];
  if (currentParts.includes(mgr.id)) {
    return res.status(400).json({ error: "Already participating" });
  }

  // Open participation: the authenticated, eligible manager joins directly; payment remains mandatory.
  beef.participants=[...new Set([...currentParts,mgr.id])];
  beef.joinRequests=(beef.joinRequests||[]).filter(id=>id!==mgr.id);
  beef.status="accepted";
  await persistStore();

  res.json({ ok: true });
});

app.post("/api/beef/respond-join", async (req, res) => {
  const mgr = getAuthenticatedManager(req);
  if (!mgr) return res.status(401).json({ error: "Login required" });

  const { beefId, requesterId, approve } = req.body || {};
  const s = await loadStore();
  const beef = (s.beefs || []).find(b => b.id === beefId);
  if (!beef) return res.status(404).json({ error: "Beef not found" });

  if(beef.locked||entryDeadlinePassed(beef.joinDeadline,beef.deadlineAt))return res.status(400).json({error:"Official deadline passed"});
  const currentParts = beef.participants || [beef.proposerId, ...(beef.opponentIds || [])];
  const isAdmin = mgr.email && mgr.email.toLowerCase() === 'bolade.oladejo@gmail.com';
  if (!currentParts.includes(mgr.id) && !isAdmin) {
    return res.status(403).json({ error: "Not a current participant" });
  }

  beef.joinApprovals = beef.joinApprovals || {};
  if (!beef.joinApprovals[requesterId]) beef.joinApprovals[requesterId] = [];

  if (approve) {
    if (isAdmin) {
      // Admin can directly approve (bypasses participant count)
      if (!beef.participants) beef.participants = currentParts;
      if (!beef.participants.includes(requesterId)) beef.participants.push(requesterId);
      beef.joinRequests = (beef.joinRequests || []).filter(id => id !== requesterId);
      await logEvent("beef_join_approved", { beefId, requester: requesterId, approver: mgr.email, byAdmin: true });
    } else {
      if (!beef.joinApprovals[requesterId].includes(mgr.id)) {
        beef.joinApprovals[requesterId].push(mgr.id);
      }
      // Only ONE participant approval needed now (reduced stress)
      if (beef.joinApprovals[requesterId].length >= 1) {
        if (!beef.participants) beef.participants = currentParts;
        if (!beef.participants.includes(requesterId)) beef.participants.push(requesterId);
        beef.joinRequests = (beef.joinRequests || []).filter(id => id !== requesterId);
        await logEvent("beef_join_approved", { beefId, requester: requesterId, approver: mgr.email });
      }
    }
  } else {
    // Decline rejects the join (admin or participant can decline)
    beef.joinRequests = (beef.joinRequests || []).filter(id => id !== requesterId);
    delete beef.joinApprovals[requesterId];
    await logEvent("beef_join_declined", { beefId, requester: requesterId, decliner: mgr.email, byAdmin: isAdmin });
  }

  writeAtomicCollection('beefs', s.beefs || []);
  writeAtomicSidecar(s);
  await persistStore();
  res.json({ ok: true, beef });
});

// Return active beefs for the logged in user or all (admin sees all)
app.get("/api/beefs", async (req, res) => {
  const mgr = getAuthenticatedManager(req);
  const s = await loadStore();
  // Reconstruct any lost beefs + paidBy from payments (beefs must never disappear)
  try { reconstructBeefsFromPayments(s); } catch (e) {}
  if (Array.isArray(s.beefs) && Array.isArray(s.payments)) {
    s.beefs.forEach(b => {
      if (!b.paidBy) b.paidBy = {};
      s.payments.filter(p => p.type === 'beef_stake' && p.beefId === b.id && p.status === 'confirmed' && p.disposition !== 'wallet_refund').forEach(p => {
        if (!b.paidBy[p.managerId]) {
          b.paidBy[p.managerId] = { amount: p.amount || b.stake || 0, ref: p.reference, paidAt: p.confirmedAt || p.at };
          b.totalStaked = (b.totalStaked || 0) + (p.amount || b.stake || 0);
        }
      });
    });
  }
  // Return all active (proposed or accepted) beefs so everyone can see and join
  let beefs = (s.beefs || []).filter(b => ['proposed', 'accepted'].includes(b.status));

  // Enrich with actual names for display + paid details + pot size (cuts taken immediately on payments)
  beefs = beefs.map(b => {
    const proposer = s.managers.find(m => m.id === b.proposerId);
    const oppNames = (b.opponentIds || []).map(oid => {
      const m = s.managers.find(mm => mm.id === oid);
      return m ? m.displayName : oid;
    });
    const partNames = (b.participants || []).map(pid => {
      const m = s.managers.find(mm => mm.id === pid);
      return m ? m.displayName : pid;
    });
    const paidDetails = [];
    let paidTotal = 0;
    if (b.paidBy) {
      Object.entries(b.paidBy).forEach(([id, p]) => {
        const m = s.managers.find(mm => mm.id === id);
        paidDetails.push({
          managerId: id,
          displayName: m ? m.displayName : id,
          amount: p.amount,
          ref: p.ref || ''
        });
        paidTotal += p.amount || 0;
      });
    }
    const potSize = b.prizePot || Math.floor(paidTotal * 0.9);
    return {
      ...b,
      proposerName: proposer ? proposer.displayName : (b.proposerName || 'Unknown'),
      opponentNames: oppNames,
      participantNames: partNames,
      paidDetails,
      currentPot: potSize,
      locked: !!b.locked || entryDeadlinePassed(b.joinDeadline,b.deadlineAt),
      joinDeadline: b.joinDeadline || null
    };
  });

  res.json({ beefs });
});

// Admin view all beefs (including settled/cancelled) with full payment details
app.get("/api/admin/beefs", async (req, res) => {
  if (!DEMO_MODE) {
    const adminTok = req.headers['x-admin-token'] || req.headers['x-sync-token'] || req.query.token;
    let allowed = !!(SYNC_TOKEN && adminTok === SYNC_TOKEN);
    if (!allowed) {
      const bearer = req.headers.authorization?.replace("Bearer ", "") || req.query.token;
      if (bearer) {
        const decoded = verifyToken(bearer);
        if (decoded && decoded.managerId) {
          const mgr = getManagerById(decoded.managerId);
          if (mgr && mgr.email && mgr.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()) {
            allowed = true;
          }
        }
      }
    }
    if (!allowed) return res.status(403).json({ error: "Unauthorized" });
  }

  const s = await loadStore();
  // Reconstruct any lost beefs + paidBy from payments (never lose paid beefs)
  try { reconstructBeefsFromPayments(s); } catch (e) {}
  if (Array.isArray(s.beefs) && Array.isArray(s.payments)) {
    s.beefs.forEach(b => {
      if (!b.paidBy) b.paidBy = {};
      s.payments.filter(p => p.type === 'beef_stake' && p.beefId === b.id && p.status === 'confirmed' && p.disposition !== 'wallet_refund').forEach(p => {
        if (!b.paidBy[p.managerId]) {
          b.paidBy[p.managerId] = { amount: p.amount || b.stake || 0, ref: p.reference, paidAt: p.confirmedAt || p.at };
          b.totalStaked = (b.totalStaked || 0) + (p.amount || b.stake || 0);
        }
      });
    });
  }
  const allBeefs = (s.beefs || []).map(b => {
    const proposer = s.managers.find(m => m.id === b.proposerId);
    const oppNames = (b.opponentIds || []).map(oid => {
      const m = s.managers.find(mm => mm.id === oid);
      return m ? m.displayName : oid;
    });
    const partNames = (b.participants || []).map(pid => {
      const m = s.managers.find(mm => mm.id === pid);
      return m ? m.displayName : pid;
    });
    const paidDetails = [];
    let paidTotal = 0;
    if (b.paidBy) {
      Object.entries(b.paidBy).forEach(([id, p]) => {
        const m = s.managers.find(mm => mm.id === id);
        paidDetails.push({
          managerId: id,
          displayName: m ? m.displayName : id,
          amount: p.amount,
          ref: p.ref || ''
        });
        paidTotal += p.amount || 0;
      });
    }
    const potSize = b.prizePot || Math.floor(paidTotal * 0.9);

    // Preview winner for admin - try target round then recent final rounds so preview shows when data is final
    let winnerPreview = null;
    if (!['settled', 'declined', 'cancelled'].includes((b.status || '').toLowerCase())) {
      const cur = (s.settings.currentRound && s.settings.currentRound.fpl) || 1;
      const candidates = [];
      const target = b.joinDeadline || (cur - 1);
      candidates.push(Math.max(1, target));
      if (cur > 1) candidates.push(cur - 1);
      candidates.push(cur);
      // dedup and limit
      const tried = [];
      for (const rr of candidates) {
        if (tried.includes(rr)) continue;
        tried.push(rr);
        try {
          const ws = computeBeefWinner(b, rr, s);
          if (ws && ws.length > 0) {
            winnerPreview = ws.map(w => ({ id: w.id, displayName: w.displayName }));
            break;
          }
        } catch (e) {}
        if (tried.length > 5) break;
      }
    }

    return {
      ...b,
      proposerName: proposer ? proposer.displayName : (b.proposerName || 'Unknown'),
      opponentNames: oppNames,
      participantNames: partNames,
      paidDetails,
      currentPot: potSize,
      locked: !!b.locked,
      joinDeadline: b.joinDeadline || null,
      winnerPreview
    };
  });
  res.json({ beefs: allBeefs });
});

// Admin cancel a beef + auto refund to wallets + reverse cuts
app.post("/api/admin/cancel-beef", async (req, res) => {
  if (!DEMO_MODE) {
    const adminTok = req.headers['x-admin-token'] || req.headers['x-sync-token'] || req.query.token;
    let allowed = !!(SYNC_TOKEN && adminTok === SYNC_TOKEN);
    if (!allowed) {
      const bearer = req.headers.authorization?.replace("Bearer ", "") || req.query.token;
      if (bearer) {
        const decoded = verifyToken(bearer);
        if (decoded && decoded.managerId) {
          const mgr = getManagerById(decoded.managerId);
          if (mgr && mgr.email && mgr.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()) {
            allowed = true;
          }
        }
      }
    }
    if (!allowed) return res.status(403).json({ error: "Unauthorized" });
  }

  const { beefId } = req.body || {};
  if (!beefId) return res.status(400).json({ error: "beefId required" });

  const ok = await cancelBeef(beefId);
  if (!ok) return res.status(400).json({ error: "Unable to cancel beef: already cancelled, not found, or settlement credits cannot be safely reconciled." });

  res.json({ ok: true, message: "Beef settlement undone if it was settled (reverted to accepted, winner payout reversed by deducting from wrong manager; pot available for correct settlement). House cuts untouched on settlement-undo (as they were taken at payment). For true cancel of an un-settled beef, full stake refunds + cut reversals. Re-settle correctly after via /api/admin/settle-beef if needed." });
});

// Admin lock beef (prevent new joins after deadline or manually). Prevents tricking after FPL GW deadline.
app.post("/api/admin/lock-beef", async (req, res) => {
  if (!DEMO_MODE) {
    const adminTok = req.headers['x-admin-token'] || req.headers['x-sync-token'] || req.query.token;
    let allowed = !!(SYNC_TOKEN && adminTok === SYNC_TOKEN);
    if (!allowed) {
      const bearer = req.headers.authorization?.replace("Bearer ", "") || req.query.token;
      if (bearer) {
        const decoded = verifyToken(bearer);
        if (decoded && decoded.managerId) {
          const mgr = getManagerById(decoded.managerId);
          if (mgr && mgr.email && mgr.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()) {
            allowed = true;
          }
        }
      }
    }
    if (!allowed) return res.status(403).json({ error: "Unauthorized" });
  }

  const { beefId, deadline } = req.body || {};
  if (!beefId) return res.status(400).json({ error: "beefId required" });

  const s = await loadStore();
  const beef = (s.beefs || []).find(b => b.id === beefId);
  if (!beef) return res.status(404).json({ error: "Beef not found" });
  if (['settled', 'declined', 'cancelled'].includes(beef.status)) {
    return res.status(400).json({ error: "Cannot lock a finished beef" });
  }

  beef.locked = true;
  beef.lockedAt = nowISO();
  if (deadline !== undefined) beef.joinDeadline = deadline;  // prefer GW number to align with FPL

  await persistStore();
  await logEvent("beef_locked", { beefId, byAdmin: true, deadline: beef.joinDeadline });

  res.json({ ok: true, message: "Beef locked. No new joins allowed.", beef });
});

// Admin force settle a specific challenge (pick winner or cancel)
// challenge settle removed (no longer using challenges)


// Admin settle for a beef (after determining winner by category/GW results).
// Applies: 90% of (n * stake) to winner, 10% of total pot to season reserve boost for the 3 group awards.
app.post("/api/admin/settle-beef", async (req, res) => {
  if (!DEMO_MODE) {
    const adminTok = req.headers['x-admin-token'] || req.headers['x-sync-token'] || req.query.token;
    let allowed = !!(SYNC_TOKEN && adminTok === SYNC_TOKEN);
    if (!allowed) {
      const bearer = req.headers.authorization?.replace("Bearer ", "") || req.query.token;
      if (bearer) {
        const decoded = verifyToken(bearer);
        if (decoded && decoded.managerId) {
          const mgr = getManagerById(decoded.managerId);
          if (mgr && mgr.email && mgr.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()) {
            allowed = true;
          }
        }
      }
    }
    if (!allowed) return res.status(403).json({ error: "Unauthorized" });
  }

  const { beefId, winnerManagerId } = req.body || {};
  if (!beefId || !winnerManagerId) return res.status(400).json({ error: "beefId and winnerManagerId required" });

  const ok = await settleBeef(beefId, winnerManagerId);
  if (!ok) return res.status(400).json({ error: "Unable to settle beef (already settled, invalid winner, or zero pot)" });

  res.json({ ok: true, message: "Beef settled. 90% to winner, 10% house cut to 1st/2nd runner-up pots." });
});

app.get("/api/me", async (req, res) => {
  const token = req.headers.authorization?.replace("Bearer ", "") || req.query.token;
  const decoded = verifyToken(token);
  if (!decoded || !decoded.managerId) return res.status(401).json({ error: "Unauthorized" });

  const mgr = getManagerById(decoded.managerId);
  if (!mgr) return res.status(404).json({ error: "Not found" });

  res.json({ manager: buildManagerView(mgr) });
});

app.get("/api/standings", async (req, res) => {
  const s0 = await loadStore();
  const histAdded = backfillWeeklyHistoryFromLedger(s0);
  const uclMoved = alignUclCurrentToSettled(s0);
  if (histAdded || uclMoved) {
    writeAtomicCollection("settings", s0.settings || {});
    setImmediate(() => { persistStore().catch(() => {}); });
  }
  const lb = getFullLeaderboard();
  const s = getStore();
  try { await populateH2HFixtures(s); } catch (e) {}
  const projections = await getProjectedPayouts();

  // FPL leagues: use cache immediately. Never wait on fantasy.premierleague.com for the page to render.
  const realLeagues = {};
  const ids = s.settings.leagueIds || {};
  if (ids.fplClassic) {
    const cached = fplLeagueCache.get(`classic:${ids.fplClassic}`);
    if (cached && cached.data) realLeagues.fplClassic = cached.data;
  }
  if (ids.fplH2h) {
    const cached = fplLeagueCache.get(`h2h:${ids.fplH2h}`);
    if (cached && cached.data) realLeagues.fplH2h = cached.data;
  }
  // UCL league if provided (placeholder for now; use template or future API)
  if (ids.ucl) {
    realLeagues.ucl = { note: "UCL league tracking via configured ID or external adapter", id: ids.ucl };
  }

  const predViewerId = (getAuthenticatedManager(req) || {}).id;
  res.json({
    currentRound: s.settings.currentRound,
    roundAverages: s.settings.roundAverages,
    ...lb,
    projections,
    realLeagues,  // Admin can use this for real standings/H2H
    leagueIds: ids,
    h2hFixtures: s.settings.h2hFixtures || {},
    h2hAutoFixtures: s.settings.h2hAutoFixtures || {},
    h2hAutoSync: s.settings.h2hAutoSync || {},
    sponsorships: s.sponsorships || [],
    potBoosts: (s.potBoosts || []).slice(-20).map(b => {  // limit recent to keep responses small/fast
      const m = s.managers.find(mm => mm.id === b.managerId);
      return {
        ...b,
        managerName: m ? m.displayName : 'Manager',
        clubName: (m && m.fplClubName) || ''
      };
    }),
    // Expose GW win history for public "GW Winners Roll" leaderboard (only weekly wins)
    history: {
      weekly: (s.settings.history && s.settings.history.weekly) || []
    },
    predictionsDisabled: PREDICTIONS_DISABLED || !!s.settings?.predictionsDisabled,
    currentPrediction: (PREDICTIONS_DISABLED || s.settings?.predictionsDisabled) ? null : predictionForViewer(livePrediction(s), predViewerId),
    predictions: (s.settings.predictions || []).map(p => predictionForViewer(p, predViewerId)),
    // Slim UCL scores (no picks) so admin MD entry can re-open without losing values. Fast payload.
    scores: (s.scores || [])
      .filter(sc => sc && sc.competition === 'ucl')
      .map(sc => ({
        managerId: sc.managerId,
        competition: 'ucl',
        round: sc.round,
        points: sc.points,
        isFinal: !!sc.isFinal,
        source: sc.source || ''
      }))
  });
  setImmediate(() => {
    if (ids.fplClassic) fetchFplLeagueStandings(ids.fplClassic, false).catch(() => {});
    if (ids.fplH2h) fetchFplLeagueStandings(ids.fplH2h, true).catch(() => {});
  });
});

// Simulation Lab: separate, authenticated, read-only FPL analytics.
const {makeSimulationProvider}=require("./simulation-data");
const simulationSnapshot=makeSimulationProvider({fetchJSON:safeFetchJSON,base:FPL_BASE});
app.get("/api/fpl/simulation",async(req,res)=>{
 const viewer=getAuthenticatedManager(req);
 if(!viewer)return res.status(401).json({error:"Login required"});
 if(!isFullyPaidFor(viewer,"fpl"))return res.status(403).json({error:"FPL membership required"});
 res.set("Cache-Control","private, no-store");
 try{const data=await simulationSnapshot(getStore(),viewer.id);return res.json(data);}
 catch(e){return res.status(503).json({error:"Simulation data is not ready. Please try again after the normal FPL sync."});}
});

app.get("/api/manager/:id/full", async (req, res) => {
  const mgr = getManagerById(req.params.id);
  if (!mgr) return res.status(404).json({ error: "Manager not found" });

  const s = getStore();
  const view = buildManagerView(mgr);
  const fplScores = s.scores.filter(sc => sc.managerId === mgr.id && sc.competition === "fpl");
  const uclScores = s.scores.filter(sc => sc.managerId === mgr.id && sc.competition === "ucl");
  const ledger = s.ledger.filter(l => l.managerId === mgr.id);
  const h2h = getH2HForManager(mgr.id);

  res.json({
    ...view,
    fplScores,
    uclScores,
    ledger,
    h2h,
    eligibleFpl: isFullyPaidFor(mgr, "fpl"),
    eligibleUcl: isFullyPaidFor(mgr, "ucl")
  });
});

// Initiate Paystack payment (real or demo)
app.post("/api/payments/initiate", async (req, res) => {
  const { managerId, competition, sponsor } = req.body || {};
  const mgr = getAuthenticatedManager(req);
  if(!mgr||mgr.id!==managerId)return res.status(401).json({error:"Login required"});

  const s = await loadStore();

  if (sponsor) {
    const {target}=sponsor;const sAmount=Number(sponsor.amount);
    if(!sponsorTargetValid(target)||!Number.isSafeInteger(sAmount)||sAmount<=0)return res.status(400).json({error:"Invalid sponsor data"});
    const bound=await bindSponsor(s,target);
    if(!bound)return res.status(400).json({error:"No eligible award round or open prediction"});
    const reference = `SP-${Date.now()}-${mgr.id.slice(-6)}`;
    s.payments.push({
      id: generateId("pay"),
      managerId: mgr.id,
      type: 'sponsor',
      sponsorTarget: target,
      sponsorName:String(sponsor.sponsorName||mgr.displayName).slice(0,100),
      targetRound:bound.round,predictionId:bound.predictionId||null,
      amount: sAmount,
      reference,
      status: "pending",
      initiatedAt: nowISO()
    });
    await persistStore();

    if (DEMO_MODE || !PAYSTACK_PUBLIC) {
      return res.json({
        demo: true,
        reference,
        amount: sAmount,
        authorizationUrl: null,
        message: "Demo sponsor payment."
      });
    }

    const initRes = await fetchPaystackInit(reference, sAmount, mgr, 'sponsor');
    return res.json({
      reference,
      amount: sAmount,
      authorizationUrl: initRes.authorization_url,
      accessCode: initRes.access_code
    });
  }

  if (req.body.beef) {
    const {beefId}=req.body.beef;const bAmount=Number(req.body.beef.amount);
    const beef=(s.beefs||[]).find(b=>b.id===beefId);
    if(!beef||!Number.isSafeInteger(bAmount)||bAmount<=0||bAmount!==Number(beef.stake)||beef.locked||entryDeadlinePassed(beef.joinDeadline,beef.deadlineAt)||!["proposed","accepted"].includes(beef.status)||beef.paidBy?.[mgr.id]||![beef.proposerId,...(beef.opponentIds||[]),...(beef.participants||[])].includes(mgr.id))return res.status(400).json({error:"Invalid or closed beef stake"});
    const reference = `BEEF-${Date.now()}-${mgr.id.slice(-6)}`;
    s.payments.push({
      id: generateId("pay"),
      managerId: mgr.id,
      type: 'beef_stake',
      beefId,
      amount: bAmount,
      reference,
      status: "pending",
      initiatedAt: nowISO()
    });
    await persistStore();

    if (DEMO_MODE || !PAYSTACK_PUBLIC) {
      return res.json({
        demo: true,
        reference,
        amount: bAmount,
        authorizationUrl: null,
        message: "Demo beef stake payment. Use simulate after."
      });
    }

    const initRes = await fetchPaystackInit(reference, bAmount, mgr, 'beef');
    return res.json({
      reference,
      amount: bAmount,
      authorizationUrl: initRes.authorization_url,
      accessCode: initRes.access_code
    });
  }

  if (req.body.potBoost) {
    const {target}=req.body.potBoost;const pAmount=Number(req.body.potBoost.amount);
    if(!Number.isSafeInteger(pAmount)||pAmount<=0)return res.status(400).json({error:"Invalid pot boost amount"});
    const event=target==="weekly"?await awardEvent(s):null;
    if(target==="weekly"&&!event)return res.status(400).json({error:"No eligible gameweek to boost"});
    const validTargets = ['weekly', 'h2h', 'overall', 'cup', 'reserve'];
    if (!validTargets.includes(target)) return res.status(400).json({ error: "Invalid pot target" });
    const reference = `BOOST-${Date.now()}-${mgr.id.slice(-6)}`;
    s.payments.push({
      id: generateId("pay"),
      managerId: mgr.id,
      type: 'pot_boost',
      potTarget: target,
      targetRound:event?.id||null,
      amount: pAmount,
      reference,
      status: "pending",
      initiatedAt: nowISO()
    });
    await persistStore();

    if (DEMO_MODE || !PAYSTACK_PUBLIC) {
      return res.json({
        demo: true,
        reference,
        amount: pAmount,
        authorizationUrl: null,
        message: `Demo pot boost to ${target}. Use simulate after.`
      });
    }

    const initRes = await fetchPaystackInit(reference, pAmount, mgr, 'pot_boost');
    return res.json({
      reference,
      amount: pAmount,
      authorizationUrl: initRes.authorization_url,
      accessCode: initRes.access_code
    });
  }

  const comp = COMPETITIONS[competition];
  if (!comp) return res.status(400).json({ error: "Invalid competition" });

  if (isFullyPaidFor(mgr, competition)) {
    return res.json({ alreadyPaid: true });
  }

  const adminFee = comp.adminFee || 0;
  const totalAmount = comp.seasonFee + adminFee;
  const reference = `DL-${competition.toUpperCase()}-${Date.now()}-${mgr.id.slice(-6)}`;

  s.payments.push({
    id: generateId("pay"),
    managerId: mgr.id,
    competition,
    amount: totalAmount,
    reference,
    status: "pending",
    initiatedAt: nowISO(),
    breakdown: { season: comp.seasonFee, admin: adminFee }
  });
  await persistStore();

  if (DEMO_MODE || !PAYSTACK_PUBLIC) {
    // Demo response — client will call simulate
    return res.json({
      demo: true,
      reference,
      amount: comp.seasonFee,
      authorizationUrl: null,
      message: "Demo mode. Use simulate endpoint after."
    });
  }

  // Real Paystack initialize
  try {
    const initRes = await fetchPaystackInit(reference, comp.seasonFee, mgr, competition);
    return res.json({
      reference,
      amount: comp.seasonFee,
      authorizationUrl: initRes.authorization_url,
      accessCode: initRes.access_code
    });
  } catch (e) {
    return res.status(502).json({ error: "Failed to initialize Paystack transaction" });
  }
});

// Compare authenticated Paystack data in integer kobo. A customer-paid fee
// is not a contribution to the league. Never accept arbitrary overpayment.
function verifiedCheckoutAmount(payment,data){
  if(!payment||!data||data.reference!==payment.reference||data.status!=="success"||data.currency!=="NGN")return null;
  const expected=payment.type?Number(payment.amount):Number(COMPETITIONS[payment.competition]?.seasonFee);
  const kobo=Math.round(expected*100),gross=data.amount,fees=data.fees;
  if(!Number.isSafeInteger(kobo)||kobo<=0||!Number.isSafeInteger(gross)||gross<kobo)return null;
  if(gross===kobo)return expected;
  if(!Number.isSafeInteger(fees)||fees<=0||gross-fees!==kobo)return null;
  return expected;
}
async function reconcileVerifiedPayment(reference){
  if(DEMO_MODE||!PAYSTACK_SECRET)return {reference,status:"unavailable"};
  const s=await loadStore(),p=(s.payments||[]).find(x=>x.reference===reference);
  if(!p)return {reference,status:"not_found"};
  if(p.status==="confirmed")return {reference,status:"already_confirmed",disposition:p.disposition||null};
  const data=(await safeFetchJSON("https://api.paystack.co/transaction/verify/"+encodeURIComponent(reference),6000,{Authorization:"Bearer "+PAYSTACK_SECRET}))?.data;
  if(p.status==="confirmed")return {reference,status:"already_confirmed",disposition:p.disposition||null};
  const expected=verifiedCheckoutAmount(p,data);
  if(expected===null)return {reference,status:data?.status==="success"?"requires_review":"not_verified"};
  // Reconciliation must not fabricate a missing challenge or credit a different participant.
  if(p.type==="beef_stake"){
    const b=(s.beefs||[]).find(x=>x.id===p.beefId);
    if(!b||Number(b.stake)!==expected||![b.proposerId,...(b.opponentIds||[]),...(b.participants||[])].includes(p.managerId))return {reference,status:"requires_review"};
  }
  const confirmed=await confirmPayment(p.managerId,p.competition,reference,expected,data);
  await queueAdminEvent("deposit-success:"+reference,"DLeague | Deposit successful",["Manager: "+(getManagerById(p.managerId)?.displayName||p.managerId),"Amount: "+notificationMoney(expected),"Reference: "+reference,confirmed.disposition?"Disposition: "+confirmed.disposition:"Verified with Paystack."],true);
  return {reference,status:"confirmed",amount:expected,disposition:confirmed.disposition||null};
}
app.post("/api/admin/reconcile-payments",async(req,res)=>{
  if(!isAdminRequest(req))return res.status(401).json({error:"Unauthorized"});
  const refs=[...new Set(Array.isArray(req.body?.references)?req.body.references:[])];
  if(!refs.length||refs.length>10||refs.some(x=>typeof x!=="string"||!/^(BEEF|SP|BOOST|DL-FPL|DL-UCL)-[A-Za-z0-9-]{1,120}$/.test(x)))return res.status(400).json({error:"Enter 1–10 exact Paystack references"});
  const results=[];
  for(const ref of refs){try{results.push(await reconcileVerifiedPayment(ref));}catch{results.push({reference:ref,status:"error_check_before_retry"});}}
  res.json({ok:true,results});
});
let lastPaymentVerify=0;
async function verifyPendingPayments(){
  if(DEMO_MODE||!PAYSTACK_SECRET||Date.now()-lastPaymentVerify<15*60000)return;
  lastPaymentVerify=Date.now();
  const s=await loadStore();
  const candidates=(s.payments||[]).filter(p=>p.status==="pending"&&p.reference&&Date.parse(p.initiatedAt)>Date.now()-7*86400000).sort((a,b)=>(Date.parse(a.lastVerifiedAt)||0)-(Date.parse(b.lastVerifiedAt)||0)).slice(0,12);
  for(const p of candidates){
    p.lastVerifiedAt=nowISO();
    const data=(await safeFetchJSON("https://api.paystack.co/transaction/verify/"+encodeURIComponent(p.reference),6000,{Authorization:"Bearer "+PAYSTACK_SECRET}))?.data;
    if(!data||p.status==="confirmed"||data.reference!==p.reference)continue;
    const expected=verifiedCheckoutAmount(p,data);
    if(expected!==null){
      if(p.type==="beef_stake"){const b=(s.beefs||[]).find(x=>x.id===p.beefId);if(!b||Number(b.stake)!==expected||![b.proposerId,...(b.opponentIds||[]),...(b.participants||[])].includes(p.managerId))continue;}
      const confirmed=await confirmPayment(p.managerId,p.competition,p.reference,expected,data);
      await queueAdminEvent("deposit-success:"+p.reference,"DLeague | Deposit successful",["Manager: "+(getManagerById(p.managerId)?.displayName||p.managerId),"Amount: "+notificationMoney(expected),"Reference: "+p.reference,confirmed.disposition?"Disposition: "+confirmed.disposition:"Verified with Paystack."],true);
    }else if(["failed","abandoned","reversed"].includes(data.status)){
      p.status="failed";await persistStore();
      await queueAdminEvent("deposit-failed:"+p.reference,"DLeague | Deposit "+data.status,["Manager: "+(getManagerById(p.managerId)?.displayName||p.managerId),"Amount: "+notificationMoney(p.amount),"Reference: "+p.reference]);
    }
  }
  const withdrawals=(s.ledger||[]).filter(l=>l.type==="payout_requested"&&l.transferReference&&["pending","otp_required","otp_finalizing"].includes(l.transferStatus)).sort((a,b)=>(Date.parse(a.lastVerifiedAt)||0)-(Date.parse(b.lastVerifiedAt)||0)).slice(0,8);
  for(const entry of withdrawals){
    entry.lastVerifiedAt=nowISO();
    const data=(await safeFetchJSON("https://api.paystack.co/transfer/verify/"+encodeURIComponent(entry.transferReference),6000,{Authorization:"Bearer "+PAYSTACK_SECRET}))?.data;
    if(data?.reference===entry.transferReference&&Number(data.amount)===Math.round(Number(entry.bankAmount)*100)&&["success","failed","reversed"].includes(data.status)&&["pending","otp_required","otp_finalizing"].includes(entry.transferStatus))await recordWithdrawalStatus(entry,data.status,getManagerById(entry.managerId));
  }
  if(candidates.length||withdrawals.length)await persistStore();
}
async function fetchPaystackInit(reference, amount, mgr, competition) {
  return new Promise((resolve, reject) => {
    const postData = JSON.stringify({
      email: mgr.email,
      amount: amount * 100, // kobo
      reference,
      callback_url: PAYSTACK_CALLBACK,
      metadata: { managerId: mgr.id, competition, league: "D League" }
    });

    const options = {
      hostname: "api.paystack.co",
      path: "/transaction/initialize",
      method: "POST",
      headers: {
        Authorization: `Bearer ${PAYSTACK_SECRET}`,
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(postData)
      }
    };

    const req = https.request(options, (res) => {
      let data = "";
      res.on("data", c => data += c);
      res.on("end", () => {
        try {
          const body = JSON.parse(data);
          if (body.status && body.data) resolve(body.data);
          else reject(new Error("Paystack init failed"));
        } catch (e) { reject(e); }
      });
    });
    req.on("error", reject);
    req.setTimeout(12000,()=>req.destroy(new Error("Paystack initialization timeout")));
    req.write(postData);
    req.end();
  }).catch(async e=>{
    await queueAdminEvent("deposit-init-error:"+reference,"DLeague | Deposit initialization failed",["Manager: "+mgr.displayName,"Reference: "+reference,"Amount: "+notificationMoney(amount),"Type: "+competition,"Check Paystack before retrying."]);
    throw e;
  });
}

// Simulate success (DEMO ONLY)
app.post("/api/payments/simulate-success", async (req, res) => {
  if (!DEMO_MODE) return res.status(403).json({ error: "Not available in production" });

  const { reference } = req.body || {};
  const s = await loadStore();
  const p = s.payments.find(pp => pp.reference === reference);
  if (!p) return res.status(404).json({ error: "Payment not found" });

  await confirmPayment(p.managerId, p.competition, reference, p.amount, { simulated: true });
  const mgr = getManagerById(p.managerId);

  res.json({ success: true, manager: buildManagerView(mgr) });
});

// Paystack webhook — THE ONLY WAY TO CONFIRM PAYMENTS
app.post("/api/paystack/webhook", async (req, res) => {
  const signature = req.headers["x-paystack-signature"];
  const rawBody = req.rawBody||JSON.stringify(req.body);
  if(!PAYSTACK_SECRET&&!DEMO_MODE)return res.status(503).send("Webhook not configured");

  if (PAYSTACK_SECRET) {
    const hash = crypto.createHmac("sha512", PAYSTACK_SECRET).update(rawBody).digest("hex");
    if (hash !== signature) {
      await logEvent("webhook_invalid_signature", {});
      return res.status(400).send("Invalid signature");
    }
  }

  const event = req.body;
  if (event && event.event === "charge.success") {
    let data = event.data || {};
    const reference = data.reference;

    const s = await loadStore();
    // More robust: find by ref even if not pending (webhook timing, OPAY etc)
    let payment = s.payments.find(p => p.reference === reference && p.status !== "confirmed");
    if (!payment) {
      payment = s.payments.find(p => p.reference === reference);
    }

    if (payment && payment.status !== "confirmed") {
      let expected=verifiedCheckoutAmount(payment,data);
      // Normal signed webhooks need no extra round trip. If the charge event
      // lacks fee details, check the provider before asking for manual review.
      if(expected===null&&PAYSTACK_SECRET&&typeof reference==="string"){
        const verified=(await safeFetchJSON("https://api.paystack.co/transaction/verify/"+encodeURIComponent(reference),6000,{Authorization:"Bearer "+PAYSTACK_SECRET}))?.data;
        if(payment.status==="confirmed")return res.status(200).send("OK");
        const verifiedAmount=verifiedCheckoutAmount(payment,verified);
        if(verifiedAmount!==null){data=verified;expected=verifiedAmount;}
      }
      if(expected===null){
        await queueAdminEvent("deposit-mismatch:"+reference,"DLeague | Deposit requires review",["Reference: "+reference,"Payment amount or currency did not match the checkout. No prize credit applied."]);return res.status(200).send("Review required");
      }
      if(payment.type==="beef_stake"){const b=(s.beefs||[]).find(x=>x.id===payment.beefId);if(!b||Number(b.stake)!==expected||![b.proposerId,...(b.opponentIds||[]),...(b.participants||[])].includes(payment.managerId)){await queueAdminEvent("deposit-review:"+reference,"DLeague | Deposit requires review",["Reference: "+reference,"Missing or inconsistent beef binding."]);return res.status(200).send("Review required");}}
      const confirmed=await confirmPayment(payment.managerId, payment.competition, reference, expected, data);
      await queueAdminEvent("deposit-success:"+reference,"DLeague | Deposit successful",["Manager: "+(getManagerById(payment.managerId)?.displayName||payment.managerId),"Amount: "+notificationMoney(expected),"Reference: "+reference,"Type: "+(payment.type||payment.competition),confirmed.disposition?"Disposition: "+confirmed.disposition:"Confirmed."],true);
      await logEvent("webhook_charge_success", { reference });
    } else if (payment) {
      // already confirmed, ignore
    } else {
      await logEvent("webhook_no_matching_payment", { reference });
    }
  }

  if(["transfer.success","transfer.failed","transfer.reversed"].includes(event?.event)&&event.data?.reference){
    const s=await loadStore(),entry=(s.ledger||[]).find(l=>l.transferReference===event.data.reference&&["payout_requested","payout_completed"].includes(l.type));
    if(entry&&Number(event.data.amount)===Math.round(Number(entry.bankAmount)*100)){
      const status=event.event.split(".")[1];
      if(status!==entry.transferStatus)await recordWithdrawalStatus(entry,status,getManagerById(entry.managerId));
    }
  }
  if(event?.event==="charge.failed"&&event.data?.reference){const p=(await loadStore()).payments.find(p=>p.reference===event.data.reference);if(p&&p.status!=="confirmed"){p.status="failed";await persistStore();await queueAdminEvent("deposit-failed:"+p.reference,"DLeague | Deposit failed",["Manager: "+(getManagerById(p.managerId)?.displayName||p.managerId),"Reference: "+p.reference,"Amount: "+notificationMoney(p.amount)]);}}
  res.status(200).send("OK");
});

// Protected sync (commissioner can also trigger via their login token)
// Emergency backup sync endpoint only - for hard sync if data out of sync. Normal is fully automatic via interval in boot.
app.post("/api/sync/run", async (req, res) => {
  if (!DEMO_MODE) {
    const syncTok = req.headers["x-sync-token"] || req.query.token;
    let allowed = !!(SYNC_TOKEN && syncTok === SYNC_TOKEN);
    if (!allowed) {
      const bearer = req.headers.authorization?.replace("Bearer ", "") || req.query.token;
      if (bearer) {
        const decoded = verifyToken(bearer);
        if (decoded && decoded.managerId) {
          const mgr = getManagerById(decoded.managerId);
          if (mgr && mgr.email && mgr.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()) {
            allowed = true;
          }
        }
      }
    }
    if (!allowed) {
      return res.status(403).json({ error: "Unauthorized - emergency use only" });
    }
  }
  const { comp } = req.body || {};
  let result;

  if (!comp || comp === "fpl") result = await syncFPL();
  if (comp === "ucl") result = await syncUCL();

  const s = await loadStore();
  res.json({ ok: true, result, lastSyncAt: s.settings.lastSyncAt, note: "Emergency hard sync only. Use sparingly." });
});

// Full export (protected)
app.get("/api/export/full", requireExportAuth, async (req, res) => {
  const s = await loadStore();
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Content-Disposition", `attachment; filename="d-league-export-${Date.now()}.json"`);
  res.send(JSON.stringify(s, null, 2));
});

// Get all managers (paid view for community)
app.get("/api/community", async (req, res) => {
  if (DEMO_MODE) await seedDemoData();
  const lb = getFullLeaderboard();
  const s = getStore();
  res.json({
    season: s.settings.seasonName,
    currentRound: s.settings.currentRound,
    averages: s.settings.roundAverages,
    lastSync: s.settings.lastSyncAt,
    paidFplCount: lb.fpl.length,
    paidUclCount: lb.ucl.length,
    managers: lb.all.map(m => ({
      id: m.id,
      name: m.displayName,
      fplPaid: m.fplPaid,
      uclPaid: m.uclPaid,
      fplScore: m.fplTotal,
      uclScore: m.uclTotal,
      combined: m.combined,
      currentFpl: m.currentFpl,
      currentUcl: m.currentUcl,
      // no fines
      wallet: m.wallet
    }))
  });
});

// H2H, Cup, Challenges endpoints (read mostly)
app.get("/api/h2h", async (req, res) => {
  const s = await loadStore();
  try { await populateH2HFixtures(s); } catch (e) {}
  res.json({ h2h: s.h2h });
});

app.get("/api/cup", async (req, res) => {
  const s = await loadStore();
  res.json({ cup: s.cup });
});

app.get("/api/challenges", async (req, res) => {
  const s = await loadStore();
  res.json({ challenges: s.challenges });
});

app.get("/api/ledger", async (req, res) => {
  const s = await loadStore();
  // Bank details are private even when the public ledger is displayed.
  res.json({ ledger: s.ledger.slice(0, 80).map(({payoutDetails, ...entry}) => entry) });
});

app.get("/api/payouts", async (req, res) => {
  const projections = await getProjectedPayouts();
  res.json(projections);
});

// Simple live ticker data
app.get("/api/ticker", async (req, res) => {
  const s = await loadStore();
  const messages = [
    `GW${s.settings.currentRound.fpl} live projections updating`,
    "Paystack webhooks are the only source of truth for payments",
    `UCL MD${s.settings.currentRound.ucl} — 8 managers eligible`,
    "No fines - removed per rules",
    "Cup QF live — check bracket"
  ];
  res.json({ messages, lastSync: s.settings.lastSyncAt });
});

// Admin-ish overview (no sensitive data)
app.get("/api/admin/overview", async (req, res) => {
  if(!isCommissionerWithdrawalRequest(req))return res.status(401).json({error:"Commissioner login required"});
  const s = await loadStore();
  const paidFpl = getEligibleManagers("fpl").length;
  const paidUcl = getEligibleManagers("ucl").length;

  const paidFplList = getEligibleManagers("fpl").map(m => ({
    id: m.id,
    displayName: m.displayName,
    restoredByAdmin: !!(m._restored || m._recoveredFromPayments)
  }));
  const paidUclList = getEligibleManagers("ucl").map(m => ({
    id: m.id,
    displayName: m.displayName,
    restoredByAdmin: !!(m._restored || m._recoveredFromPayments)
  }));

  const recentLedger = (s.ledger || []).slice(-30);
  const recentEvents = (s.events || []).slice(-50); // more for admin cockpit history
  const allChallenges = (s.challenges || []);
  const sponsorships = (s.sponsorships || []);
  const totalHouseCommission = (s.ledger || []).filter(l => l.type === "house_commission").reduce((sum, l) => sum + Math.abs(l.amount || 0), 0);

  // Full managers summary for admin insight (includes accessCode for convenience)
  const managersSummary = s.managers.map(m => ({
    id: m.id,
    displayName: m.displayName,
    email: m.email,
    accessCode: m.accessCode,
    fplClubName: m.fplClubName || '',
    fplPaid: !!s.payments.find(p => p.managerId === m.id && p.competition === 'fpl' && p.status === 'confirmed'),
    uclPaid: !!s.payments.find(p => p.managerId === m.id && p.competition === 'ucl' && p.status === 'confirmed'),
    fplTeam: m.fpl || {},
    uclTeam: m.ucl || {},
    selfRegistered: !!m.selfRegistered,
    teamIdMissing: !!m.teamIdMissing,
    wallet: getWalletBalance(m.id)
  }));

  res.json({
    totalManagers: s.managers.length,
    paidFpl,
    paidUcl,
    paidFplList,
    paidUclList,
    totalPaymentsConfirmed: s.payments.filter(p => p.status === "confirmed").length,
    totalFines: 0,
    lastSync: s.settings.lastSyncAt,
    reserveEstimate: await getProjectedPayouts(),
    recentLedger,
    pendingWithdrawalApprovals:(s.ledger||[]).filter(l=>l.type==="payout_requested"&&l.transferStatus==="awaiting_approval").map(l=>({
      id:l.id,managerId:l.managerId,displayName:s.managers.find(m=>m.id===l.managerId)?.displayName||l.managerId,
      gross:-Number(l.amount),bankAmount:Number(l.bankAmount),fee:Number(l.fee),at:l.at,
      paid:isPaidManagerForWithdrawal(s,l.managerId)
    })),
    otpRequiredWithdrawals:(s.ledger||[]).filter(l=>l.type==="payout_requested"&&l.transferStatus==="otp_required"&&l.transferCode).map(l=>({
      id:l.id,managerId:l.managerId,displayName:s.managers.find(m=>m.id===l.managerId)?.displayName||l.managerId,
      bankAmount:Number(l.bankAmount),reference:l.transferReference,at:l.otpRequestedAt||l.at,
      attempts:Number(l.otpAttempts||0)
    })),
    recentEvents,
    challenges: allChallenges,
    sponsorships,
    managers: managersSummary,
    totalHouseCommission,  // 10% side cuts (beefs, sponsors, challenges)
    serviceFees: {
      fpl: s.settings.houseFplAdmin || 0,   // ₦5,000 per FPL paid manager (admin/service only)
      ucl: s.settings.houseUclAdmin || 0    // ₦2,500 per UCL
    },
    leagueLocked: s.settings.leagueLocked || { fpl: false, ucl: false },
    leagueIds: s.settings.leagueIds || { fplClassic: '', fplH2h: '', ucl: '' },
    complaints: (s.complaints || []).slice(0, 30),
    beefCount: (s.beefs || []).length,
    firstRunnerUpPot: s.settings.firstRunnerUpPot || 0,
    secondRunnerUpPot: s.settings.secondRunnerUpPot || 0
  });
});

// Trigger settlement (protected, for admin/commissioner)
app.post("/api/settle/run", async (req, res) => {
  if (!DEMO_MODE) {
    const syncTok = req.headers["x-sync-token"] || req.query.token;
    let allowed = !!(SYNC_TOKEN && syncTok === SYNC_TOKEN);
    if (!allowed) {
      // allow logged-in commissioner (the ayo account) using their normal login Bearer token
      const bearer = req.headers.authorization?.replace("Bearer ", "") || req.query.token;
      if (bearer) {
        const decoded = verifyToken(bearer);
        if (decoded && decoded.managerId) {
          const mgr = getManagerById(decoded.managerId);
          if (mgr && mgr.email && mgr.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()) {
            allowed = true;
          }
        }
      }
    }
    if (!allowed) {
      return res.status(403).json({ error: "Unauthorized" });
    }
  }
  const { comp } = req.body || {};
  await autoSettleIfNeeded(comp==="fpl"||comp==="ucl"?comp:"all");

  res.json({ ok: true, message: "Settlements processed, payouts initiated where possible. End-of-season awards run if applicable." });
});

// Explicit end-of-season (H2H + runner ups) - safe to call anytime, idempotent-ish via pot zeroing
app.post("/api/admin/settle-end-season", async (req, res) => {
  if (!DEMO_MODE) {
    const adminTok = req.headers['x-admin-token'] || req.headers['x-sync-token'] || req.query.token;
    let allowed = !!(SYNC_TOKEN && adminTok === SYNC_TOKEN);
    if (!allowed) {
      const bearer = req.headers.authorization?.replace("Bearer ", "") || req.query.token;
      if (bearer) {
        const decoded = verifyToken(bearer);
        if (decoded && decoded.managerId) {
          const mgr = getManagerById(decoded.managerId);
          if (mgr && mgr.email && mgr.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()) {
            allowed = true;
          }
        }
      }
    }
    if (!allowed) return res.status(401).json({ error: "Unauthorized" });
  }
  const awarded = await settleEndOfSeasonH2HAndRunners();
  res.json({ ok: true, awarded, message: "End of season H2H + runner-up awards processed using league IDs + teamId matching." });
});

// Debug endpoint for persistence health (admin only). Shows exactly what is on disk right now.
app.get("/api/admin/persistence-status", async (req, res) => {
  if (!DEMO_MODE) {
    const adminTok = req.headers['x-admin-token'] || req.headers['x-sync-token'] || req.query.token;
    let allowed = !!(SYNC_TOKEN && adminTok === SYNC_TOKEN);
    if (!allowed) {
      const bearer = req.headers.authorization?.replace("Bearer ", "") || req.query.token;
      if (bearer) {
        const decoded = verifyToken(bearer);
        if (decoded && decoded.managerId) {
          const mgr = getManagerById(decoded.managerId);
          if (mgr && mgr.email && mgr.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()) {
            allowed = true;
          }
        }
      }
    }
    if (!allowed) return res.status(401).json({ error: "Unauthorized" });
  }

  const dbPath = path.join(DATA_DIR, "dleague.db");
  const sidecarPath = path.join(DATA_DIR, "current-state.json");
  const backupsDir = path.join(DATA_DIR, "backups");

  // Check our per-collection atomic files (the most frequently written for user data)
  const atomicFiles = ['managers', 'payments', 'ledger', 'beefs', 'sponsorships', 'settings'];
  const atomicStatus = {};
  atomicFiles.forEach(name => {
    const p = path.join(DATA_DIR, `current-${name}.json`);
    try {
      if (fsSync.existsSync(p)) {
        const stat = fsSync.statSync(p);
        const data = JSON.parse(fsSync.readFileSync(p, 'utf8'));
        atomicStatus[name] = {
          exists: true,
          mtime: stat.mtime.toISOString(),
          count: Array.isArray(data) ? data.length : (typeof data === 'object' ? Object.keys(data).length : 0)
        };
      } else {
        atomicStatus[name] = { exists: false };
      }
    } catch (e) {
      atomicStatus[name] = { exists: false, error: e.message };
    }
  });

  let dbMgrCount = 0, dbPayCount = 0;
  try {
    if (!db) initSQLite(0);
    const mgrRow = db.prepare("SELECT value FROM store WHERE key = ?").get("managers");
    const payRow = db.prepare("SELECT value FROM store WHERE key = ?").get("payments");
    dbMgrCount = mgrRow ? JSON.parse(mgrRow.value || "[]").length : 0;
    dbPayCount = payRow ? JSON.parse(payRow.value || "[]").length : 0;
  } catch (e) { /* ignore */ }

  let sideMgrCount = 0, sideLast = null, sideEmails = [], sideBeefCount = 0;
  let sidecarData = null;
  try {
    if (fsSync.existsSync(sidecarPath)) {
      sidecarData = JSON.parse(fsSync.readFileSync(sidecarPath, "utf8"));
      sideMgrCount = (sidecarData.managers || []).length;
      sideBeefCount = (sidecarData.beefs || []).length;
      sideLast = sidecarData.settings && sidecarData.settings.lastPersistedAt;
      sideEmails = (sidecarData.managers || []).map(m => m.email).filter(Boolean).slice(0, 10);
    }
  } catch (e) { /* */ }

  let latestBackup = null, bestBackupCount = 0;
  try {
    if (fsSync.existsSync(backupsDir)) {
      const files = fsSync.readdirSync(backupsDir).filter(f => f.startsWith("store-") && f.endsWith(".json")).sort().reverse();
      for (const f of files) {
        try {
          const d = JSON.parse(fsSync.readFileSync(path.join(backupsDir, f), "utf8"));
          const c = (d.managers || []).length;
          if (!latestBackup) latestBackup = { file: f, count: c };
          if (c > bestBackupCount) bestBackupCount = c;
        } catch {}
      }
    }
  } catch (e) {}

  const sideBeefs = sidecarData ? (sidecarData.beefs || []).length : 0;
  const atomicBeefCount = atomicStatus.beefs ? atomicStatus.beefs.count : 0;
  const runnerPots = {
    firstRunnerUpPot: (sidecarData && sidecarData.settings && sidecarData.settings.firstRunnerUpPot) || 0,
    secondRunnerUpPot: (sidecarData && sidecarData.settings && sidecarData.settings.secondRunnerUpPot) || 0
  };
  res.json({
    dataDir: DATA_DIR,
    dbFile: dbPath,
    dbManagers: dbMgrCount,
    dbPayments: dbPayCount,
    sidecarFile: sidecarPath,
    sidecarExists: fsSync.existsSync(sidecarPath),
    sidecarManagers: sideMgrCount,
    sidecarBeefs: sideBeefCount,
    atomicBeefCount,
    sidecarLastPersisted: sideLast,
    sidecarSampleEmails: sideEmails,
    bestBackupManagersSeen: bestBackupCount,
    latestBackupSample: latestBackup,
    runnerUpPots: runnerPots,
    atomicFiles: atomicStatus,
    lastHealthPing,
    healthPingCount,
    note: "Beefs protected via atomic current-beefs.json + payment reconstruction. After restore use /api/admin/repair-beefs then /api/admin/force-persist-all. Runner up pots (1st 60% / 2nd 40%) funded immediately on paid beefs & sponsors."
  });
});

// WhatsApp / OG landing for Prediction of the Week — crawlers get title+prize; humans go to the app card.
app.get("/share/prediction", async (req, res) => {
  try {
    const s = await loadStore();
    const p = livePrediction(s);
    const origin = (process.env.RENDER_EXTERNAL_URL || `${req.protocol}://${req.get("host")}`).replace(/\/$/, "");
    const id = (p && p.id) || "live";
    const dest = `${origin}/?prediction=${encodeURIComponent(id)}`;
    const title = p ? p.title : "Prediction of the Week";
    const prize = p ? Number(p.prize || 0) : 0;
    const esc = (t) => String(t || "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>D League • Prediction of the Week</title>
  <meta name="description" content="${esc(title)} — Prize ₦${prize.toLocaleString()}">
  <meta property="og:title" content="D League • Prediction of the Week">
  <meta property="og:description" content="${esc(title)} — Prize ₦${prize.toLocaleString()} • Blind pool until lock">
  <meta property="og:url" content="${esc(dest)}">
  <meta property="og:type" content="website">
  <meta http-equiv="refresh" content="0;url=${esc(dest)}">
  <style>
    body { margin:0; font-family: system-ui, sans-serif; background:#111; color:#fff; display:flex; min-height:100vh; align-items:center; justify-content:center; }
    a { color:#00ff85; font-weight:800; text-decoration:none; }
    .c { max-width:28rem; padding:2rem; border:2px solid #00ff85; border-radius:1.5rem; background:#0a1a12; }
    .p { color:#00ff85; font-size:2rem; font-weight:900; }
  </style>
</head>
<body>
  <div class="c">
    <div style="color:#ffaa00; font-weight:800; letter-spacing:.08em; font-size:.75rem;">PREDICTION OF THE WEEK</div>
    <h1 style="font-size:1.5rem; margin:.5rem 0 1rem;">${esc(title)}</h1>
    <div class="p">₦${prize.toLocaleString()}</div>
    <p style="color:#aaa;">Blind pool. Login and drop your answer in the Clubhouse.</p>
    <p><a href="${esc(dest)}">ENTER THE CLUBHOUSE →</a></p>
  </div>
</body>
</html>`);
  } catch (e) {
    res.redirect("/?prediction=live");
  }
});

// Catch all for SPA
app.get("*", (req, res) => {
  res.sendFile(path.join(BASE_DIR, "public", "index.html"));
});

// ============ BOOT ============

async function boot() {
  console.log("[BOOT] Starting with hardened persistence (current-state.json sidecar + multi-source merge + WAL checkpoints)");
  console.warn('[STORAGE] Render Free local databases are ephemeral: redeploy, restart or idle spin-down can wipe all managers and ledgers.');
  console.warn('[STORAGE] Store a full export OFF the server after every important transaction, or migrate to persistent external storage.');

  // IMPORTANT: Do not select a managers-only atomic collection as the whole store here.
  // It used to win the equal-count tie against full SQLite/sidecar snapshots and overwrite
  // ledgers, scores, payments and settings with defaults before loadStore could merge them.
  // loadStore performs the multi-source recovery first; only it may promote data to disk.

  let store = await loadStore();
  console.log(`[BOOT] Initial loadStore: ${store.managers?.length || 0} managers, payments: ${(store.payments||[]).length}`);

  // Log exactly who we have (very useful on Render deploys)
  const loadedEmails = (store.managers || []).map(m => m.email || m.displayName || m.id).slice(0, 20);
  console.log("[BOOT] Loaded manager emails/names:", loadedEmails.join(", ") || "(none)");

  // Always attempt enrichment at boot using sidecar/best (merge only, keep freshest ledger/winnings)
  const bestAtBoot = findBestBackupData();
  const sideAtBoot = (() => {
    try {
      const p = path.join(DATA_DIR, 'current-state.json');
      return fsSync.existsSync(p) ? JSON.parse(fsSync.readFileSync(p, 'utf8')) : null;
    } catch { return null; }
  })();
  const beforeBoot = (store.managers || []).length;
  if (sideAtBoot || bestAtBoot) {
    const mgrById = new Map((store.managers || []).map(m => [m.id, m]));
    let added = 0;
    [sideAtBoot, bestAtBoot].forEach(src => {
      (src && src.managers || []).forEach(m => {
        if (m && m.id && !mgrById.has(m.id)) {
          mgrById.set(m.id, m);
          added++;
        }
      });
    });
    if (added > 0) {
      store.managers = Array.from(mgrById.values());
      storeCache = store;
      console.log(`[BOOT] Boot enrichment added ${added} managers from sidecar/best (ledger + recent winnings preserved).`);
      await persistStore().catch(()=>{});
    }
  }

  // Force a WAL checkpoint early to help with unclean shutdowns from Render sleep/wake
  try {
    if (db) db.pragma("wal_checkpoint(FULL)");
  } catch (cpErr) { console.warn("[store] early checkpoint warning:", cpErr.message); }

  // Always recover any paid people whose manager records were dropped. Payments + scores + ledger are source of truth.
  await recoverOrphanedPaidManagers();

  if (DEMO_MODE) {
    await seedDemoData();
  } else {
    await ensureAdminManager();

  }

  // Run recovery again after possible demo seed (demo seed can wipe but we heal paid)
  await recoverOrphanedPaidManagers();

  // Final aggressive self-heal on every boot: re-run loadStore (which now always picks the richest source and merges)
  // then force a persist. This is our best guarantee that managers + full ledger are correct after any restart.
  try {
    const healed = await loadStore();
    await persistStore();
    console.log(`[BOOT FINAL SELF-HEAL] Healed & persisted: ${(healed.managers||[]).length} managers, ${(healed.ledger||[]).length} ledger entries`);
  } catch (e) {
    console.warn('[BOOT FINAL SELF-HEAL] failed', e.message);
  }

  const finalS = getStore();
  const finalMgrCount = (finalS.managers || []).length;
  const finalPayCount = (finalS.payments || []).length;
  const finalLedgerCount = (finalS.ledger || []).length;
  const finalSide = (() => { try { const p = path.join(DATA_DIR, 'current-state.json'); return fsSync.existsSync(p) ? JSON.parse(fsSync.readFileSync(p,'utf8')) : null; } catch{ return null; } })();
  console.log(`[BOOT FINAL] Managers: ${finalMgrCount} | Payments: ${finalPayCount} | Ledger entries: ${finalLedgerCount}`);
  console.log(`[BOOT FINAL] current-state.json present: ${!!finalSide} with ${(finalSide && finalSide.managers ? finalSide.managers.length : 0)} managers`);
  if (finalMgrCount <= 1) {
    console.warn("[BOOT WARNING] Low manager count after all recovery. Check Render disk mount + use admin restore endpoints if needed. Re-add via /api/admin/add-manager (it will create or update by email).");
  }

  app.listen(PORT, () => {
    console.log(`\n✅  D League Clubhouse is running!`);
    console.log(`    Open this in your browser:  http://localhost:${PORT}\n`);
    console.log(`    (Keep this terminal window open while using the app)`);
    console.log(`    DEMO_MODE=${DEMO_MODE}  |  NODE_ENV=${process.env.NODE_ENV || "development"}\n`);
  });

  // Fully automatic data refresh and settlements in production (no manual needed, use for backup only)
  if (!DEMO_MODE) {
    // Initial after start
    setTimeout(async () => {
      try {
        await syncFPL();
        await syncUCL();
        await verifyPendingPayments();
        await drainAdminMail();
      } catch (e) { console.error('[AUTO] initial sync error', e); }
    }, 10000);

    // Periodic every 30 min to catch GW/MD conclusion
    setInterval(async () => {
      try {
        console.log('[AUTO SYNC] Running periodic refresh and settle...');
        await syncFPL();
        await syncUCL();
        await verifyPendingPayments();
        await drainAdminMail();
      } catch (e) { console.error('[AUTO] periodic error', e); }
    }, 30 * 60 * 1000);
  }

  // === CREATIVE FREE-TIER KEEP-ALIVE / MAINTENANCE (while process is awake) ===
  // Every 5 minutes while the service is running (woken by pings/users/webhooks):
  // - Force write all durable sidecars and atomics (ensures state is fresh).
  // - Full WAL checkpoint.
  // This "keeps it ready" without manual work. Combined with external free pinger, it helps stay consistent 24/7.
  // No sleep prevention from inside (Render free will sleep without traffic), but instant heal on any traffic.
  setInterval(async () => {
    try {
      const s = await loadStore();
      writeAtomicSidecar(s);
      writeAtomicCollection('managers', s.managers);
      writeAtomicCollection('payments', s.payments);
      writeAtomicCollection('ledger', s.ledger);
      writeAtomicCollection('beefs', s.beefs || []);
      writeAtomicCollection('sponsorships', s.sponsorships || []);
      writeAtomicCollection('scores', s.scores || []);
      writeAtomicCollection('settings', s.settings || {});
      if (db) db.pragma("wal_checkpoint(FULL)");
      console.log('[MAINTENANCE] Sidecars + checkpoint refreshed while awake');
    } catch (e) {
      console.warn('[MAINTENANCE] failed', e.message);
    }
  }, 5 * 60 * 1000); // 5 min
}

boot().catch(err => {
  console.error("Boot failed", err);
  process.exit(1);
});

// Best-effort WAL checkpoint on shutdown (helps durability across sleeps/deploys)
['SIGINT', 'SIGTERM', 'SIGUSR2'].forEach(sig => {
  process.on(sig, () => {
    try {
      if (db) {
        db.pragma("wal_checkpoint(FULL)");
        console.log("[store] WAL checkpoint on shutdown");
      }
    } catch (e) { /* ignore */ }
    process.exit(0);
  });
});
