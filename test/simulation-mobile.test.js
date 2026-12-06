"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),vm=require("node:vm");
const read=f=>fs.readFileSync(path.join(__dirname,"..",f),"utf8");
test("responsive simulator assets are included and isolated from shared modal",()=>{
 const html=read("public/index.html"),css=read("public/simulation-mobile.css"),js=read("public/simulation-lab.js");
 assert.ok(html.includes('/simulation-mobile.css'));
 assert.ok(read("tailwind.config.js").includes("./public/simulation-lab.js"));
 assert.ok(css.includes("100dvh")&&css.includes("overflow-y: auto")&&css.includes("max-width: 640px"));
 assert.ok(css.includes("attr(data-label)")&&css.includes("repeat(2,minmax(0,1fr))"));
 assert.ok(js.includes('dialog.showModal()')&&js.includes('Close Simulation Lab')&&js.includes('pageSize=8')&&js.includes('td.dataset.label'));
 assert.ok(!js.includes('$("modal-content")'));
 new Function(js);
});
test("simulation worker dispatches all three actions and reports errors without UI writes",()=>{
 const calls=[],messages=[];
 const self={ClubhouseSimulation:{run:(d,o)=>{calls.push(["run",d,o]);return 1;}},ClubhouseIntelligence:{analyze:()=>2,awards:()=>3},postMessage:x=>messages.push(x)};
 vm.runInNewContext(read("public/simulation-worker.js"),{self,importScripts:(...urls)=>{assert.equal(urls.length,2);}});
 for(const action of ["run","analyze","awards","invalid"])self.onmessage({data:{action,data:{round:14},options:{trials:1000}}});
 assert.equal(messages[0].result,1);assert.equal(messages[1].result,2);assert.equal(messages[2].result,3);assert.equal(messages[3].ok,false);
 assert.equal(calls[0][1].round,14);
 const js=read("public/simulation-lab.js");
 assert.ok(js.includes('new Worker("/simulation-worker.js")')&&js.includes("worker.terminate()")&&js.includes("ticket!==generation"));
});
