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
 assert.ok(js.includes('new Worker("/simulation-worker.js?v=20261206-responsive2")')&&js.includes("worker.terminate()")&&js.includes("ticket!==generation"));
});

test("frontend assets revalidate and all simulator release dependencies share the version",()=>{
 const server=read("server.js"),html=read("public/index.html"),lab=read("public/simulation-lab.js"),worker=read("public/simulation-worker.js");
 const version="20261206-responsive2";
 for(const asset of ["tailwind.css","styles.css","simulation-mobile.css","app.js","simulation-engine.js","simulation-intelligence.js","simulation-lab.js"])assert.ok(html.includes("/"+asset+"?v="+version));
 assert.ok(lab.includes("/simulation-worker.js?v="+version));
 assert.ok(worker.includes("/simulation-engine.js?v="+version)&&worker.includes("/simulation-intelligence.js?v="+version));
 const start=server.indexOf("app.use(express.static("),end=server.indexOf("// Ensure data dir",start),snippet=server.slice(start,end);
 let config;new Function("app","express","path","BASE_DIR","IS_PRODUCTION",snippet)({use:()=>{}},{static:(dir,c)=>{config=c;return ()=>{};}},{join:()=>""},"",true);
 assert.equal(config.maxAge,"1h");
 for(const path of ["index.html","app.js","simulation-mobile.css","simulation-worker.js","other.PNG"]){
  const headers={};config.setHeaders({setHeader:(k,v)=>headers[k]=v},path);
  assert.equal(headers["Cache-Control"],path.endsWith("PNG")?undefined:"no-cache, must-revalidate");
 }
});
