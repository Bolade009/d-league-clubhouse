"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
const E=require("../public/simulation-engine"),I=require("../public/simulation-intelligence");
function data(){
 const types=[1,2,2,2,2,3,3,3,3,4,4,1,2,3,4];
 const players=types.map((type,i)=>({id:i+1,type,name:"P"+(i+1),team:(i%5)+1,cost:50,form:4,ppg:4,minutes:1000,status:"a",xgi90:.5}));
 players.push({id:99,type:3,name:"Premium",team:6,cost:75,form:8,ppg:8,minutes:1100,status:"a",xgi90:1});
 const picks=types.map((type,i)=>({element:i+1,type,position:i+1,multiplier:i===5?2:i<11?1:0,isVice:i===6,points:4}));
 const squads=[{id:"a",name:"A",picks,priorTotal:500,points:45,transferCost:0,chip:null},{id:"b",name:"B",picks:picks.map(x=>({...x})),priorTotal:499,points:45,transferCost:0,chip:null}];
 const fixtures=[1,3,5].map((home,i)=>({id:i+1,event:14,home,away:home+1,homeDifficulty:3,awayDifficulty:3,started:false,finished:false,provisional:false}));
 const nextFixtures=fixtures.map(f=>({...f,event:15,id:f.id+10}));
 return {round:14,viewerId:"a",asOf:"2026-12-06T10:00:00Z",players,squads,fixtures,nextFixtures,horizons:{15:nextFixtures,16:nextFixtures.map(f=>({...f,event:16,id:f.id+20}))},eligibleCount:2,live:players.map(p=>({id:p.id,points:0,minutes:0})),h2h:[["a","b"]],contests:[{kind:"Beef",category:"cap-clutch",ids:["a","b"],prize:13500}],predictions:[{title:"Top midfielder",choices:[{id:6,label:"P6"},{id:99,label:"Premium"}],votes:[{answer:"P6",eligible:true}]}]};
}
test("optimizer compares captain/vice pairs, respects outgoing selection and price cap, and reports horizon",()=>{
 const d=data(),a=I.analyze(d,{maxPrice:7.5,outId:6,trials:100});
 assert.equal(a.captains.length,11);assert.ok(a.captains.every(x=>x.name!==x.vice));assert.ok(a.captains[0].points>=a.captains[10].points);
 assert.equal(a.horizon.length,2);assert.ok(a.transfers.every(x=>x.out===6&&x.cost<=7.5));assert.ok(a.transfers.some(x=>x.in===99));assert.equal(I.analyze(d,{maxPrice:7,outId:6,trials:100}).transfers.length,0);
});
test("threat radar and rank swing preserve shared ownership; missing future fixtures never fabricate forecasts",()=>{
 const d=data(),r=E.run(d,{trials:100,swing:{id:6,points:5}});assert.equal(r.rows[0].mean,r.rows[1].mean);assert.equal(r.threats[0].beat,0);assert.equal(r.threats[0].overtake,0);assert.equal(r.swing.before,r.swing.after);assert.ok(r.swing.points>0);
 assert.equal(I.analyze({...d,nextFixtures:null}),null);
});
test("award forecasts share tied outcomes, omit incomplete contests, and measure only verified actuals",()=>{
 const d=data(),r=I.awards(d,100);assert.equal(r.contests.length,1);assert.ok(r.contests[0].leaders.every(x=>x.prob===1));assert.equal(r.predictions.length,1);assert.ok(r.predictions[0].own>=0&&r.predictions[0].own<=1);
 const bad=I.awards({...d,contests:[{kind:"Sponsored award",category:"top-scorer",ids:["a"],prize:1000}]},100);assert.equal(bad.contests.length,0);
 const a=I.accuracy([{round:12,mean:50,low:40,high:60},{round:13,mean:60,low:50,high:70},{round:14,mean:70,low:60,high:80}],[{round:12,points:55},{round:13,points:45}]);assert.equal(a.count,2);assert.equal(a.mae,10);assert.equal(a.bias,-5);assert.equal(a.coverage,.5);
});
test("notifications contain one compact simulator CTA, private backup messages remain untouched",()=>{
 const src=fs.readFileSync(path.join(__dirname,"..","server.js"),"utf8");
 const a=src.indexOf("function simulationPromoText"),b=src.indexOf("async function sendEmail",a);
 const fn=new Function("clubhouseLink",src.slice(a,b)+"\nreturn simulationNoticeText;")(x=>"https://example.test"+x);
 const msg=fn(["Results"]);assert.equal(msg.split("SIMULATION LAB").length,2);assert.ok(msg.includes("/?sim=1"));
 assert.ok(src.includes("text:simulationNoticeText(lines)")&&src.includes("text:simulationNoticeText(item.lines)")&&src.includes('const max=key.startsWith("round:")?3500:12000'));
 const admin=src.slice(src.indexOf("async function queueAdminEvent"),src.indexOf("function queueInformationalNotice"));assert.ok(!admin.includes("simulationPromoText")&&!admin.includes("simulationNoticeText"));
 for(const f of ["simulation-engine.js","simulation-intelligence.js","simulation-lab.js","app.js"])new Function(fs.readFileSync(path.join(__dirname,"..","public",f),"utf8"));
});
