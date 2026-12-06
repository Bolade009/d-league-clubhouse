/* Keep simulation computation off the mobile browser's main UI thread. */
"use strict";
importScripts("/simulation-engine.js?v=20261206-responsive2","/simulation-intelligence.js?v=20261206-responsive2");
self.onmessage=event=>{
 const {action,data,options}=event.data||{};
 try{
  let result;
  if(action==="run")result=self.ClubhouseSimulation.run(data,options);
  else if(action==="analyze")result=self.ClubhouseIntelligence.analyze(data,options);
  else if(action==="awards")result=self.ClubhouseIntelligence.awards(data);
  else throw Error("Unknown simulation action");
  self.postMessage({ok:true,result});
 }catch(e){self.postMessage({ok:false,error:String(e.message||"Simulation failed")});}
};
