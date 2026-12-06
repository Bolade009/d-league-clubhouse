"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
const engine=require("../public/simulation-engine"),{simulationSquads,makeSimulationProvider}=require("../simulation-data");
const picks=Array.from({length:15},(_,i)=>({element:i+1,position:i+1,type:[1,2,2,2,2,3,3,3,3,4,4,1,2,3,4][i],multiplier:i===5?2:i<11?1:0,isVice:i===6,points:3}));
function data(){const players=picks.map(p=>({id:p.element,name:"P"+p.element,type:p.type,team:1,form:4,ppg:4,minutes:900,status:"a",xgi90:.4}));
 const squad={id:"a",name:"A",picks,points:36,chip:null,priorTotal:500,transferCost:0};
 const fixture={id:1,event:14,home:1,away:2,homeDifficulty:3,awayDifficulty:3,finished:false,provisional:false,started:false};
 return {viewerId:"a",round:14,asOf:"2026-12-06T10:00:00Z",players,fixtures:[fixture],nextFixtures:[{...fixture,id:2,event:15}],live:players.map(p=>({id:p.id,points:0,minutes:0})),squads:[squad,{...squad,id:"b",name:"B"}],eligibleCount:2,h2h:[["a","b"]]};}
test("shared player samples give identical squads identical results and ties",()=>{
 const r=engine.run(data(),{trials:100,seed:42});assert.equal(r.rows[0].mean,r.rows[1].mean);assert.equal(r.rows[0].win,1);assert.equal(r.rows[1].win,1);assert.equal(r.h2h.draw,1);
});
test("autosubs, vice captain, bench boost and triple captain score correctly",()=>{
 const draw=new Map(picks.map(p=>[p.element,{points:3,played:true}]));
 draw.set(6,{points:0,played:false});
 const s={picks,chip:null};assert.equal(engine.lineupScore(s,draw,"current"),36);
 assert.equal(engine.lineupScore({...s,chip:"bboost"},draw,"current"),45);
 assert.equal(engine.lineupScore({...s,chip:"3xc"},draw,"current"),39);
 assert.equal(engine.lineupScore({...s,final:true,points:89},draw,"current"),89);
});
test("next GW clears last chip, supports captain, legal swap, transfer, and private plan",()=>{
 const d=data(),s={...d.squads[0],chip:"3xc",picks:picks.map(p=>p.element===6?{...p,multiplier:3}:p)},players=new Map(d.players.map(p=>[p.id,p]));
 players.set(99,{id:99,type:3});
 const rival=engine.scenarioSquad({...s,id:"b"},"next",{captain:8,chip:"bboost"},"a",players);
 assert.equal(rival.chip,null);assert.equal(rival.picks.find(p=>p.multiplier>1).element,6);
 const own=engine.scenarioSquad(s,"next",{replace:6,add:99,swapIn:14,swapOut:7,captain:99,vice:14,chip:"bboost",hit:4},"a",players);
 assert.equal(own.chip,"bboost");assert.equal(own.picks.find(p=>p.multiplier>1).element,99);assert.equal(own.picks.find(p=>p.element===14).position,7);assert.equal(own.transferCost,4);assert.equal(s.picks[5].element,6);
 assert.throws(()=>engine.scenarioSquad(s,"next",{swapIn:12,swapOut:2,captain:6},"a",players),/formation/);
});
test("final official results override the projection and missing data is not silently treated as zero",()=>{
 const d=data();d.squads[0]={...d.squads[0],final:true,points:88};d.squads[1]={...d.squads[1],picks:[]};const r=engine.run(d,{trials:100});assert.equal(r.coverage,1);assert.equal(r.rows[0].mean,88);assert.throws(()=>engine.run({...d,nextFixtures:[]},{mode:"next"}),/unavailable/);
});
test("read-only provider returns an allowlist, excludes unpaid managers and caches shared feed",async()=>{
 const s={settings:{currentRound:{fpl:14},h2hAutoFixtures:{14:{"1":"2","2":"1"}},lastSyncAt:"2026-12-06T10:00:00Z"},managers:[{id:"a",displayName:"A",fpl:{teamId:"1"},email:"secret@test",accessCode:"secret",payoutDetails:"bank"},{id:"b",displayName:"B",fpl:{teamId:"2"}},{id:"c",fpl:{teamId:"3"}}],payments:[{managerId:"a",competition:"fpl",status:"confirmed",reference:"secret"},{managerId:"b",competition:"fpl",status:"confirmed"}],ledger:[{secret:"secret"}],scores:[{managerId:"a",competition:"fpl",round:14,picks,points:36,source:"live-projection",secret:"secret"}]};
 assert.equal(simulationSquads(s,14).length,2);
 const d=data();let calls=0;const fetchJSON=async url=>{calls++;if(url.includes("bootstrap"))return {events:[{id:14,is_current:true}],elements:d.players.map(p=>({id:p.id,web_name:p.name,team:p.team,element_type:p.type,form:p.form,points_per_game:p.ppg,minutes:p.minutes,status:p.status})),teams:[{id:1,short_name:"AAA"}]};if(url.includes("/live/"))return {elements:d.live.map(p=>({id:p.id,stats:{total_points:p.points,minutes:p.minutes}}))};return [{id:1,event:url.endsWith("15")?15:14,team_h:1,team_a:2}];};
 const provider=makeSimulationProvider({fetchJSON,base:"https://example.test",clock:()=>1760000000000});
 s.settings.predictions=[{round:14,status:"locked",answerType:"player",choices:[{id:"6",label:"P6"},{id:"invalid",label:"Invalid"}],votes:[{managerId:"a",text:"P6",at:"2026-12-05T09:00:00Z"}],deadlineAt:"2026-12-05T11:00:00Z"}];
 const before=JSON.stringify(s),result=await provider(s,"a");
 assert.equal(result.predictions.length,1);assert.deepEqual(result.predictions[0].choices,[{id:6,label:"P6"}]);assert.equal(result.predictions[0].votes[0].eligible,true);await provider(s,"b");
 assert.equal(calls,5);assert.equal(JSON.stringify(s),before);assert.equal(result.squads.length,2);assert.equal(result.h2h.length,1);
 assert.ok(!/secret|accessCode|payoutDetails|teamId|ledger|reference/.test(JSON.stringify(result)));
});
test("new scripts parse and route is authenticated and separate from financial code",()=>{
 for(const file of ["public/simulation-engine.js","public/simulation-lab.js","simulation-data.js","public/app.js","server.js"])new Function(fs.readFileSync(path.join(__dirname,"..",file),"utf8"));
 const src=fs.readFileSync(path.join(__dirname,"..","server.js"),"utf8"),start=src.indexOf('app.get("/api/fpl/simulation"'),end=src.indexOf('app.get("/api/manager/:id/full"',start),route=src.slice(start,end);
 assert.ok(route.includes("getAuthenticatedManager(req)")&&route.includes("isFullyPaidFor(viewer"));
 assert.ok(!/persistStore|settleWeeklyPot|s\.ledger\.push/.test(route));
});
