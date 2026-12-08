"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
const src=fs.readFileSync(path.join(__dirname,"..","server.js"),"utf8");
const extract=(a,b)=>src.slice(src.indexOf(a),src.indexOf(b,src.indexOf(a)));
test("commissioner late picks eligible before kickoff; existing picks preserved",async()=>{
 const now=Date.now(),date=n=>new Date(n).toISOString();
 const p={id:"gw14",round:14,metric:"midfielder-top",status:"locked",answerType:"player",deadlineAt:date(now-10000),votes:[{managerId:"a",text:"Original",at:date(now-20000)}]};
 const s={managers:[{id:"a",displayName:"A"},{id:"b",displayName:"B"},{id:"c",displayName:"C"}],settings:{predictions:[p]}};
 let kickoff=now+60000,started=false,authorized=true;
 const ctx={isAdminRequest:()=>authorized,loadStore:async()=>s,getPredictionsList:s=>s.settings.predictions,entryDeadlinePassed:()=>true,fplEvents:[{id:14,deadline_time:date(now+120000)}],safeFetchJSON:async()=>[{event:14,kickoff_time:date(kickoff),started}],FPL_BASE:"mock",nowISO:()=>date(now),isFullyPaidFor:m=>m.id!=="c",canonicalPredictionAnswer:(p,t)=>t==="Valid"?"Valid":null,parsePredictionOptions:()=>[],persistStore:async()=>{},logEvent:async()=>{},queueAdminBackup:async()=>{},predictionForViewer:p=>p};
 const h=new Function(...Object.keys(ctx),extract("function predictionDeadlinePassed(",'app.post("/api/admin/prediction/:id/vote-for"')+"\nreturn {recordCommissionerPredictions,predictionVoteEligible};")(...Object.values(ctx));
 let status=200,result;const res={status:n=>{status=n;return res},json:x=>{result=x;return x}};
 const req={params:{id:"gw14"},body:{approveLate:true,lateReason:"Commissioner exception before kickoff",votes:[{managerId:"a",text:"Valid"},{managerId:"b",text:"Valid"},{managerId:"c",text:"Valid"}]}};
 authorized=false;await h.recordCommissionerPredictions(req,res);assert.equal(status,401);authorized=true;
 status=200;await h.recordCommissionerPredictions(req,res);assert.equal(status,200);assert.equal(result.results.filter(x=>x.status==="saved").length,1);assert.equal(p.votes.length,2);assert.equal(p.votes[0].text,"Original");assert.equal(h.predictionVoteEligible(p,p.votes[1]),true);assert.equal(h.predictionVoteEligible(p,{at:date(now),enteredByAdmin:true}),false);assert.equal(h.predictionVoteEligible(p,{...p.votes[1],at:date(kickoff)}),false);
 started=true;await h.recordCommissionerPredictions(req,res);assert.equal(status,409);
 started=false;kickoff=now-1;await h.recordCommissionerPredictions(req,res);assert.equal(status,409);
 assert.ok(src.includes("&&predictionVoteEligible(pred,v)"));
});
test("settlement reminder personalizes next prediction and never reveals hidden picks",()=>{
 const fn=new Function("notificationMoney","clubhouseLink",extract("function upcomingPredictionReminder(","function queuePredictionLaunch(")+"\nreturn upcomingPredictionReminder;")(String,x=>"https://example.test"+x);
 const now=Date.now(),deadline=new Date(now+60000).toISOString(),event={id:15,deadline_time:deadline},s={settings:{predictions:[{round:15,status:"open",deadlineAt:deadline,title:"Next question",prize:5000,votes:[{managerId:"a",text:"private answer"}]}]}};
 const a=fn(s,event,"a",now).join(" "),b=fn(s,event,"b",now).join(" ");
 assert.ok(a.includes("already recorded"));assert.ok(!a.includes("private answer"));assert.ok(b.includes("not entered yet")&&b.includes("prediction=1")&&b.includes("Next question"));assert.equal(fn(s,event,"b",now+60001).length,0);s.settings.predictions[0].status="locked";assert.equal(fn(s,event,"b",now).length,0);assert.ok(src.includes("lines.push(...upcomingPredictionReminder(s,nextDeadline,m.id))"));
});
