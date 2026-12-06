"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
const src=fs.readFileSync(path.join(__dirname,"..","server.js"),"utf8");
const extract=(a,b)=>src.slice(src.indexOf(a),src.indexOf(b,src.indexOf(a)));
test("tied beef payout is linked, exact, idempotent and reversible",async()=>{
 const s={beefs:[{id:"b",category:"cap-clutch",status:"accepted",joinDeadline:14,prizePot:2701,paidBy:{a:{amount:1000},b:{amount:1000},c:{amount:1000}}}],managers:[{id:"a",displayName:"A"},{id:"b",displayName:"B"}],ledger:[],settings:{}};
 let seq=0;const ctx={loadStore:async()=>s,notificationLedgerIds:()=>new Set(),generateId:p=>p+(++seq),nowISO:()=>new Date().toISOString(),writeAtomicCollection:()=>{},persistStore:async()=>{},logEvent:async()=>{},queueNewLedgerNotice:()=>{},queueAdminBackup:async()=>{}};
 const h=new Function(...Object.keys(ctx),extract("async function settleBeefTied(","let settlementTail=")+"\nreturn {settleBeefTied,cancelBeef};")(...Object.values(ctx));
 assert.equal(await h.settleBeefTied("b",["a","b"]),true);assert.equal(await h.settleBeefTied("b",["a","b"]),false);
 assert.deepEqual(s.ledger.map(l=>l.amount),[1350,1351]);assert.ok(s.ledger.every(l=>l.beefId==="b"&&l.settlementId===s.beefs[0].settlementId));
 assert.equal(await h.cancelBeef("b"),true);assert.equal(s.beefs[0].status,"accepted");assert.equal(s.ledger.reduce((n,l)=>n+l.amount,0),0);assert.equal(Object.keys(s.beefs[0].paidBy).length,3);
});
test("restored preset recovers missing flag without changing explicit manual settings",async()=>{
 const f=new Function("BEEF_LOGIC_MAP","entryDeadlinePassed","getPredictionsList","nextOpenEvent","persistStore","queuePredictionLaunch","nowISO",extract("async function maintainWeeklyEntries(","async function settleAutomaticPredictions(")+"\nreturn maintainWeeklyEntries;")({"cap-clutch":"highestCaptain"},()=>false,()=>[],()=>null,async()=>{},()=>{},()=>new Date().toISOString());
 const s={beefs:[{category:"cap-clutch",status:"accepted",joinDeadline:14},{category:"cap-clutch",status:"accepted",joinDeadline:14,autoSettle:false},{category:"custom",status:"accepted",joinDeadline:14}]};
 await f(s,[]);assert.equal(s.beefs[0].autoSettle,true);assert.equal(s.beefs[1].autoSettle,false);assert.equal(s.beefs[2].autoSettle,undefined);
});
test("recap uses actual final captain data and current tied payout only",()=>{
 const f=new Function("notificationMoney",extract("function weeklyResultDetails(","function upcomingPredictionReminder(")+"\nreturn weeklyResultDetails;")(String);
 const s={managers:[{id:"a",displayName:"A"},{id:"b",displayName:"B"},{id:"c",displayName:"C"}],scores:["a","b","c"].map((id,i)=>({managerId:id,competition:"fpl",round:14,isFinal:true,source:"official-fpl",picks:[{name:i<2?"Calvert-Lewin":"Haaland",multiplier:2,points:i<2?13:6}]})),beefs:[{id:"b1",category:"cap-clutch",joinDeadline:14,status:"settled",proposerId:"a",paidBy:{a:{amount:1000},b:{amount:1000},c:{amount:1000}},stake:1000,prizePot:2700,settlementId:"current",winner:"A & B"}],ledger:[{type:"beef_win",beefId:"b1",round:14,managerId:"a",settlementId:"current",amount:1350},{type:"beef_win",beefId:"b1",round:14,managerId:"b",settlementId:"current",amount:1350},{type:"beef_win",beefId:"b1",round:14,managerId:"a",settlementId:"old",amount:999}],settings:{predictions:[]},sponsorships:[]};
 const r=f(s,14),lines=r.linesFor("a").join("\n");assert.ok(r.ready);assert.ok(lines.includes("26 captaincy pts")&&lines.includes("12 captaincy pts")&&lines.includes("You won."));assert.ok(!lines.includes("999"));
});
