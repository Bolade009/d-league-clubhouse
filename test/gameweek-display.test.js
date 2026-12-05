"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
const src=fs.readFileSync(path.join(__dirname,"..","public","app.js"),"utf8");
test("locked current prediction remains visible with picks while upcoming entry stays separate",()=>{
 const i=src.indexOf("function pastPredictionsHtml("),j=src.indexOf("function renderPredictionWeek(",i);
 assert.ok(i>=0&&j>i);
 const data={currentPrediction:{id:"gw15",round:15,status:"open"},predictions:[{id:"old",round:14,status:"superseded",title:"Previous question",votes:[{text:"old"}]},{id:"gw14",round:14,status:"locked",title:"Current midfielder question",votes:[{displayName:"Test",text:"Test midfielder"}],prize:5000},{id:"gw15",round:15,status:"open",title:"Upcoming"},{id:"gw13",round:13,status:"settled",title:"Settled question"}]};
 const f=new Function("standingsData","escPred","isCommissionerClient",src.slice(i,j)+"\nreturn pastPredictionsHtml;")(data,String,()=>false);
 const active=f(true),past=f();
 assert.ok(active.includes("GAMEWEEK 14")&&active.includes("Current midfielder question")&&active.includes("Test midfielder"));
 assert.ok(!active.includes("Previous question")&&!past.includes("Current midfielder question"));
 assert.ok(past.includes("Previous question")&&past.includes("Settled question"));
 assert.ok(!active.includes("Upcoming")&&!past.includes("Upcoming"));
});
test("beef display uses stored gameweek rather than relabeling based on current round",()=>{
 assert.ok(src.includes("const displayGW = b.joinDeadline || null;"));
 assert.ok(src.includes("const displayGW = bf.joinDeadline || null;"));
 assert.ok(!src.includes("Math.max(joinGW, currentGW)"));
});
