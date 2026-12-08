"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
const src=fs.readFileSync(path.join(__dirname,"..","server.js"),"utf8");
const extract=(a,b)=>src.slice(src.indexOf(a),src.indexOf(b,src.indexOf(a)));
const deadline="2026-12-05T11:00:00.000Z",kickoff="2026-12-05T12:30:00.000Z";
function fixture(){
 const choices=[{id:"159",label:"Caicedo (Chelsea)"},{id:"426",label:"B.Fernandes (Man Utd)"},{id:"7",label:"Other"}],answers=choices.slice(0,2).map(c=>c.label);
 const votes=Array.from({length:7},(_,i)=>({managerId:"m"+i,text:i===2?answers[1]:"Other",enteredByAdmin:true,at:i<4?"2026-12-05T11:16:20.015Z":"2026-12-05T12:26:53.886Z",...(i>=4?{adminLateApproved:true,adminLateKickoffAt:kickoff,adminLateReason:"Approved"}:{})}));
 const p={id:"legacy-replacement-id",round:14,metric:"midfielder-top",answerType:"player",status:"settled",noWinner:true,voided:false,prize:5000,deadlineAt:deadline,settledAt:"2026-12-07T12:16:42.265Z",winners:[],answer:answers.join(" / "),choices,votes,title:"GW14: Who will be the highest-scoring FPL midfielder?"};
 const rows=votes.map(v=>({managerId:v.managerId})),s={ledger:[],settings:{predictions:[p,{round:15,status:"open"}]},managers:rows.map(r=>({id:r.managerId,displayName:r.managerId}))};
 return {s,p,rows,event:{id:14,finished:true,data_checked:true,deadline_time:deadline},fixtures:[{event:14,finished:true,kickoff_time:kickoff}],answers};
}
function harness(f){
 let notices=0,backups=0;
 const ctx={DEMO_MODE:false,FPL_BASE:"https://example.invalid",finalRoundScores:()=>f.rows,safeFetchJSON:async()=>f.fixtures,resolveOpenPrediction:async()=>f.answers,nowISO:()=>"2026-12-08T10:30:00.000Z",generateId:()=>"credit1",persistStore:async()=>{},notificationSnapshot:()=>f.s,logEvent:async()=>{},queueAdminBackup:async()=>{backups++},queueInformationalNotice:()=>{notices++},queueWhatsAppNotice:()=>{notices++}};
 return {...new Function(...Object.keys(ctx),extract("function predictionVoteEligible(","async function recordCommissionerPredictions(")+extract("const GW14_REPAIR_KEY=","async function autoAwardPresets(")+"\nreturn {gw14RepairPlan,gw14CorrectionDetails,reconcileAuditedGW14Prediction,predictionVoteEligible};")(...Object.values(ctx)),notices:()=>notices,backups:()=>backups};
}
test("reinstates four original picks, credits winner exactly once, preserves GW15",async()=>{
 const f=fixture(),h=harness(f),original=f.p.votes.map(v=>v.at),gw15=JSON.stringify(f.s.settings.predictions[1]);
 assert.equal(h.gw14RepairPlan(f.s,f.p,f.rows,f.event,f.fixtures,f.answers).affected.length,4);
 await h.reconcileAuditedGW14Prediction(f.s,f.event);
 assert.deepEqual(f.p.votes.map(v=>v.at),original);assert.ok(f.p.votes.every(v=>h.predictionVoteEligible(f.p,v)));
 assert.equal(f.p.noWinner,false);assert.deepEqual(f.p.winners,[{managerId:"m2",displayName:"m2",amount:5000}]);
 assert.equal(f.s.ledger.length,1);assert.equal(f.s.ledger[0].predictionId,f.p.id);assert.equal(f.s.ledger[0].round,14);
 assert.ok(h.gw14CorrectionDetails(f.s));assert.equal(h.backups(),1);assert.equal(h.notices(),2);
 await h.reconcileAuditedGW14Prediction(f.s,f.event);assert.equal(f.s.ledger.length,1);assert.equal(h.backups(),1);assert.equal(JSON.stringify(f.s.settings.predictions[1]),gw15);
});
test("refuses discrepancies and prior payout",()=>{
 for(const mutate of [f=>{f.fixtures[0].kickoff_time="2026-12-05T12:00:00.000Z"},f=>{f.event.data_checked=false},f=>{f.answers=["Other"]},f=>{f.rows.pop()},f=>{f.p.votes[0].at="2026-12-05T12:31:00.000Z"},f=>{f.s.ledger.push({type:"prediction_win",round:14,amount:5000})},f=>{f.s.ledger.push({predictionId:f.p.id,amount:5000})}]){
 const f=fixture();mutate(f);assert.equal(harness(f).gw14RepairPlan(f.s,f.p,f.rows,f.event,f.fixtures,f.answers),null);}
});
test("WhatsApp recap has no selected H2H fixtures or simulation promo",()=>{
 const wa=extract('if(wa&&job.kind==="round"','if(!emailEnabled||entries.some');
 assert.ok(!wa.includes("highlights")&&!wa.includes("H2H ARENA"));assert.ok(wa.includes("H2H top 3")&&wa.includes("Classic top 3")&&wa.includes("shortWeeklyPrizeLines"));
 const sender=extract("function queueWhatsAppNotice(","function queueCompetitionNotice(");assert.ok(sender.includes("const max=1200"));assert.ok(!sender.includes("SIMULATION LAB"));
});
