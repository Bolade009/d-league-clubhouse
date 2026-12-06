/* Native Clubhouse Simulation Lab; all hypothetical changes remain in this browser. */
(function(){
"use strict";
const el=(tag,cls,text)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=text;return n;};
const append=(parent,...children)=>{children.forEach(c=>parent.appendChild(c));return parent;};
const btn=(label,click)=>{const n=el("button","dl-sim-action",label);n.type="button";n.onclick=click;return n;};
const field=(label,input)=>append(el("label","block text-xs text-[#aaa]"),el("span","block mb-1",label),input);
const select=()=>el("select","w-full p-2 rounded-xl bg-[#111] text-white border border-[#333] text-sm");
function options(node,items,selected){node.replaceChildren();for(const [id,name] of items){const o=el("option","",name);o.value=String(id);node.append(o);}if(items.some(x=>String(x[0])===String(selected)))node.value=String(selected);}
const pct=x=>Math.round(100*x)+"%",n1=x=>Number.isFinite(x)?x.toFixed(1):"—";
const chipLabel=x=>({bboost:"Bench Boost","3xc":"Triple Captain",wildcard:"Wildcard",freehit:"Free Hit",manager:"Assistant Manager"}[x]||"None");
const summary=(label,value)=>append(el("div","dl-sim-card"),el("div","text-xs text-[#aaa]",label),el("div","dl-sim-card-value",value));
function table(rows,heads){
 const wrap=el("div","dl-sim-table-wrap"),t=el("table","dl-sim-table"),h=el("thead"),tr=el("tr");
 t.setAttribute("role","table");heads.forEach(x=>{const th=el("th","",x);th.scope="col";tr.append(th);});h.append(tr);t.append(h);
 const body=el("tbody");t.append(body);wrap.append(t);
 const pageSize=8;let page=0,visibleRows=rows;
 const pager=el("div","dl-sim-pagination"),prev=el("button","","‹ Previous"),next=el("button","","Next ›"),status=el("span");
 prev.type=next.type="button";status.setAttribute("aria-live","polite");
 const ranked=heads[0]==="#"&&heads.includes("Manager");
 const search=el("input","");search.type="search";search.placeholder="Search manager or rank";search.setAttribute("aria-label","Search projected rankings");
 function draw(){
  body.replaceChildren();
  const count=Math.max(1,Math.ceil(visibleRows.length/pageSize));page=Math.min(page,count-1);
  for(const row of visibleRows.slice(page*pageSize,(page+1)*pageSize)){
   const tr=el("tr");tr.setAttribute("role","row");
   row.forEach((x,i)=>{const td=el("td","",String(x??"—"));td.setAttribute("role","cell");td.dataset.label=heads[i]||"";if(i===(heads[0]==="#"?1:0))td.dataset.primary="true";tr.append(td);});
   body.append(tr);
  }
  prev.disabled=page===0;next.disabled=page+1>=count;status.textContent=visibleRows.length?(page*pageSize+1)+"–"+Math.min(visibleRows.length,(page+1)*pageSize)+" of "+visibleRows.length:"No matching managers";
 }
 prev.onclick=()=>{if(page>0){page--;draw();}};next.onclick=()=>{if((page+1)*pageSize<visibleRows.length){page++;draw();}};
 if(ranked){wrap.prepend(search);search.addEventListener("input",()=>{const q=search.value.trim().toLowerCase();visibleRows=rows.filter(row=>!q||String(row[1]).toLowerCase().includes(q)||String(row[0])===q);page=0;draw();});}
 if(rows.length>pageSize||ranked){append(pager,prev,status,next);wrap.append(pager);}draw();
 return wrap;
}
function createDialog(){
 const prior=document.querySelector(".dl-sim-dialog");if(prior){prior.close();prior.remove();}
 const opener=document.activeElement,dialog=el("dialog","dl-sim-dialog"),header=el("header","dl-sim-header"),heading=el("h2","dl-sim-heading","⚡ CLUBHOUSE SIMULATION LAB"),close=el("button","dl-sim-close","×"),root=el("div","dl-sim-root");
 heading.id="dl-sim-heading";dialog.setAttribute("aria-labelledby",heading.id);close.type="button";close.setAttribute("aria-label","Close Simulation Lab");
 close.onclick=()=>dialog.close();append(header,heading,close);append(dialog,header,root);document.body.append(dialog);
 dialog.addEventListener("close",()=>{dialog.remove();if(opener?.isConnected)opener.focus({preventScroll:true});},{once:true});
 dialog.addEventListener("click",event=>{if(event.target!==dialog)return;const rect=dialog.getBoundingClientRect();if(event.clientX<rect.left||event.clientX>rect.right||event.clientY<rect.top||event.clientY>rect.bottom)dialog.close();});
 dialog.showModal();return root;
}
function createRunner(root){
 let active=null;
 function cancel(){if(active){const task=active;active=null;task.worker.terminate();clearTimeout(task.timer);task.reject(new Error("Simulation cancelled"));}}
 root.closest("dialog").addEventListener("close",cancel,{once:true});
 function direct(action,data,opts){
  if(action==="run")return window.ClubhouseSimulation.run(data,opts);
  if(action==="analyze")return window.ClubhouseIntelligence.analyze(data,opts);
  return window.ClubhouseIntelligence.awards(data);
 }
 return {cancel,async run(action,data,options){
  cancel();
  if(typeof Worker!=="function")return direct(action,data,options);
  let worker;try{worker=new Worker("/simulation-worker.js?v=20261206-responsive2");}catch{return direct(action,data,options);}
  return new Promise((resolve,reject)=>{
   const finish=(fn,val)=>{if(active?.worker!==worker)return;clearTimeout(active.timer);active=null;worker.terminate();fn(val);};
   active={worker,reject,timer:setTimeout(()=>finish(reject,new Error("Simulation timed out. Try again.")),45000)};
   worker.onmessage=e=>e.data?.ok?finish(resolve,e.data.result):finish(reject,new Error(e.data?.error||"Simulation failed"));
   worker.onerror=()=>finish(reject,new Error("Simulation engine could not start. Refresh and retry."));
   try{worker.postMessage({action,data,options});}catch(e){finish(reject,e);}
  });
 }};
}
window.openClubhouseSimulation=async function(initialMode="current",compareInitial=null){
 if(currentLeagueMode!=="fpl")return;
 if(!currentManager?.fplPaid){alert("Simulation Lab requires FPL membership.");return;}
 const root=createDialog(),runner=createRunner(root);
 append(root,el("div","text-xs text-[#aaa]","FPL • private what-if analysis • no changes to official points, squads or wallets"),el("p","text-sm","Loading official FPL data…"));
 try{
  const data=await fetchJSON("/api/fpl/simulation");if(!root.isConnected)return;
  const engine=window.ClubhouseSimulation;if(!engine)throw Error("Simulation engine is unavailable. Refresh the page.");
  const players=new Map(data.players.map(p=>[p.id,p])),own=data.squads.find(s=>s.id===data.viewerId);
  root.replaceChildren();append(root,el("p","text-xs text-[#aaa]","Responsive edition • Illustrative forecasts, not official results. Shared player performances across managers."));
  const timestamp=el("p","text-xs text-[#aaa]","Squads synced: "+(data.syncAt?new Date(data.syncAt).toLocaleString():"unknown")+" • FPL live feed: "+(data.sourceTimes.live?new Date(data.sourceTimes.live).toLocaleString():"unavailable"));root.append(timestamp);
  const mode=select(),compare=select();options(mode,[["current","Current GW "+data.round],...(data.round<38?[["next","Plan GW "+(data.round+1)]]:[])],initialMode);
  const defaultOpponent=data.h2h.find(p=>p.includes(data.viewerId))?.find(id=>id!==data.viewerId);
  options(compare,[["","Official current H2H opponent / none"],...data.squads.filter(x=>x.id!==data.viewerId).map(x=>[x.id,x.name])],compareInitial||defaultOpponent||"");
  const controls=el("div","dl-sim-grid");append(controls,field("Simulation mode",mode),field("Compare against a rival",compare));root.append(controls);
  const planner=el("details","dl-sim-planner");planner.open=true;root.append(planner);
  const captain=select(),vice=select(),chip=select(),replace=select(),add=select(),swapIn=select(),swapOut=select(),hit=el("input","w-full p-2 bg-[#111] rounded-xl border border-[#333] text-white");
  hit.type="number";hit.min="0";hit.max="40";hit.step="4";hit.value="0";
  const names=id=>players.get(id)?.name||"Player "+id;
  const ownPicks=(own?.planningPicks||own?.picks||[]).slice().sort((a,b)=>a.position-b.position);
  options(replace,[["","No transfer"],...ownPicks.map(p=>[p.element,names(p.element)])],"");
  options(chip,[["","No chip"],["bboost","Bench Boost (hypothetical)"],["3xc","Triple Captain (hypothetical)"]],"");
  const planControls=el("div","dl-sim-grid");
  append(planControls,field("Replace player (optional)",replace),field("Bring in same-position player",add),field("Bench → starter (optional)",swapIn),field("Starter → bench",swapOut),field("Captain",captain),field("Vice-captain",vice),field("Test chip",chip),field("Assumed transfer deduction",hit));
  append(planner,el("summary","","YOUR PRIVATE GW PLAN"),el("p","text-xs text-[#aaa]","Your last synced squad is the starting point. Rival squads are held unchanged; no assumption that any previously used chip is still available. Transfer cost and budget legality must be checked on FPL."),planControls);
  function hypothetical(){return ownPicks.map(p=>({...p,element:Number(replace.value)===p.element&&Number(add.value)?Number(add.value):p.element}));}
  function updateCaptains(){
   const ps=hypothetical(),a=Number(swapIn.value),b=Number(swapOut.value),starting=ps.filter(p=>p.position<=11&&p.element!==b||a&&p.element===a);
   const previous=ownPicks.find(p=>p.multiplier>1)?.element;
   options(captain,starting.map(p=>[p.element,names(p.element)]),Number(captain.value)||previous);
   options(vice,[["","Not specified"],...starting.filter(p=>p.element!==Number(captain.value)).map(p=>[p.element,names(p.element)])],Number(vice.value)||ps.find(p=>p.isVice)?.element||"");
  }
  function updateSwaps(){const ps=hypothetical();options(swapIn,[["","No bench swap"],...ps.filter(p=>p.position>11).map(p=>[p.element,names(p.element)])],swapIn.value);options(swapOut,[["","No starter swap"],...ps.filter(p=>p.position<=11).map(p=>[p.element,names(p.element)])],swapOut.value);updateCaptains();}
  function updateTransfers(){const old=players.get(Number(replace.value));options(add,[["","Select replacement"],...data.players.filter(p=>old&&p.type===old.type&&!ownPicks.some(x=>x.element===p.id)&&p.status!=="u").sort((a,b)=>(b.form||0)-(a.form||0)).map(p=>[p.id,p.name+" • "+(p.cost/10).toFixed(1)+"m • form "+(p.form??"—")])],add.value);updateSwaps();}
  replace.onchange=updateTransfers;add.onchange=updateSwaps;swapIn.onchange=updateCaptains;swapOut.onchange=updateCaptains;captain.onchange=updateCaptains;updateTransfers();
  const price=el("input","w-full p-2 bg-[#111] rounded-xl border border-[#333] text-white");price.type="number";price.min="3.5";price.max="20";price.step="0.1";price.placeholder="e.g. 8.0";
  const optOut=select();options(optOut,[["","All players (price ceiling only)"],...ownPicks.map(p=>[p.element,names(p.element)])],"");planner.append(field("Optimizer outgoing player (optional)",optOut),field("Incoming price ceiling (£m; for a selected outgoing player use selling price + bank)",price));
  const swingBox=el("div","dl-sim-grid"),swingPlayer=select(),swingDelta=select();
  options(swingPlayer,[["","No hypothetical event"],...data.players.filter(p=>data.fixtures.some(f=>!f.finished&&!f.provisional&&(f.home===p.team||f.away===p.team))&&data.squads.some(s=>s.picks.some(x=>x.element===p.id))).sort((a,b)=>a.name.localeCompare(b.name)).map(p=>[p.id,p.name])],"");
  options(swingDelta,[["3","+3 points (e.g. assist)"],["4","+4 points"],["5","+5 points"],["6","+6 points"],["-2","−2 points"],["10","+10 points"]],"3");
  append(swingBox,field("Live rank swing: choose player",swingPlayer),field("Extra raw FPL points (illustrative)",swingDelta));root.append(swingBox);
  const output=el("div","dl-sim-section"),extra=el("div","dl-sim-section");let generation=0;
  function readPlan(){if(mode.value!=="next"||!own)return null;if(Boolean(replace.value)!==Boolean(add.value)||Boolean(swapIn.value)!==Boolean(swapOut.value))throw Error("Complete both fields of any transfer or lineup swap.");return {replace:Number(replace.value),add:Number(add.value),swapIn:Number(swapIn.value),swapOut:Number(swapOut.value),captain:Number(captain.value),vice:Number(vice.value),chip:chip.value,hit:Number(hit.value)};}
  const runButton=btn("Run 1,000 scenarios",()=>render()),intelligenceButton=btn("Run advanced intelligence",()=>renderIntelligence());
  const actions=el("div","dl-sim-grid");append(actions,runButton,intelligenceButton);root.append(actions,output,extra);
  function renderIntelligence(){
   const ticket=++generation;runner.cancel();runButton.disabled=false;extra.replaceChildren(el("p","text-xs text-[#aaa]","Calculating advanced insights…"));intelligenceButton.disabled=true;
   setTimeout(async()=>{try{
    if(!root.isConnected||ticket!==generation)return;
    const I=window.ClubhouseIntelligence;if(!I)throw Error("Refresh to load the intelligence engine.");
    extra.replaceChildren();extra.scrollIntoView({block:"start",behavior:"smooth"});
    if(mode.value==="next"){
      const a=await runner.run("analyze",data,{plan:readPlan(),maxPrice:price.value?Number(price.value):null,outId:Number(optOut.value)||null,hit:Math.max(0,Number(hit.value)||0)});if(!root.isConnected||ticket!==generation)return;
      if(!a)throw Error("A complete permanent squad and next fixture schedule are required.");
      append(extra,el("h3","font-bold text-[#00ff85]","🎯 CAPTAIN OPTIMIZER"),table(a.captains.slice(0,5).map(x=>[x.name,x.vice,n1(x.points),(x.gain>=0?"+":"")+n1(x.gain)]),["Captain","Vice","Squad xPts","vs selected"]));
      append(extra,el("h3","font-bold text-[#00ff85]","🔁 TRANSFER OPTIMIZER"),el("p","text-xs text-[#aaa]","Shortlisted one-transfer alternatives to your selected plan; net gain assumes the entered extra hit. Confirm your actual selling price and bank in FPL."));
      if(a.transfers.length)extra.append(table(a.transfers.slice(0,5).map(x=>[x.outName+" → "+x.inName,"£"+x.cost.toFixed(1)+"m",(x.gain>=0?"+":"")+n1(x.gain)]),["Transfer","Cost","Net xPts gain"]));else extra.append(el("p","text-xs","Enter your maximum affordable price to see the legal-club, same-position shortlist."));
      append(extra,el("h3","font-bold text-[#00ff85]","📆 FIXTURE HORIZON & CHIP TIMING"),el("p","text-xs text-[#aaa]","Unchanged planned XI and captain, forecast fixture difficulty, no future transfer assumptions. Chip upside is hypothetical, not proof of availability."));
      extra.append(table(a.horizon.map(x=>["GW"+x.gw,n1(x.points),"+"+n1(x.bb),"+"+n1(x.tc)]),["GW","No chip xPts","BB upside","TC upside"]));
      extra.append(el("p","text-xs text-[#aaa]","Recorded chips: "+(a.chipHistory.map(x=>"GW"+x.round+" "+chipLabel(x.chip)).join(", ")||"None recorded")+" • Confirm your current chip inventory on FPL."));
    }else{
      const a=await runner.run("awards",data,{});if(!root.isConnected||ticket!==generation)return;
      append(extra,el("h3","font-bold text-[#00ff85]","🏅 AWARD & PREDICTION FORECASTS"),el("p","text-xs text-[#aaa]","Joint-first scenario frequency, not a settlement instruction. Only complete supported contests are shown."));
      for(const c of a.contests)append(extra,el("p","font-semibold",c.kind+" • "+c.category+" • ₦"+c.prize.toLocaleString()),table(c.leaders.slice(0,5).map(x=>[x.name,pct(x.prob)]),["Manager","Joint / outright first"]));
      for(const p of a.predictions)append(extra,el("p","font-semibold",p.title),table(p.leaders.map(x=>[x.name,pct(x.prob)]),["Projected answer","Joint / outright first"]),el("p","text-xs",p.own===null?"No verified eligible personal entry.":"Your eligible entry: "+pct(p.own)+" estimated correct."));
      if(!a.contests.length&&!a.predictions.length)extra.append(el("p","text-xs","No supported contest with sufficient data."));
    }
    let records=[];const key="dl_sim_accuracy_v1:"+data.seasonName+":"+data.viewerId;
    try{records=JSON.parse(localStorage.getItem(key)||"[]");if(!Array.isArray(records))records=[];}catch{}
    const history=I.accuracy(records,data.actuals);
    append(extra,el("h3","font-bold text-[#00ff85]","📈 MODEL ACCURACY TRACKER"),el("p","text-xs text-[#aaa]","First pre-final current-GW forecast per round on this device, compared with official final scores. No fabricated backtest."));
    if(history.count){append(extra,el("p","text-sm","Verified GWs: "+history.count+" • Mean absolute error: "+n1(history.mae)+" pts • 80% interval hit rate: "+pct(history.coverage)),table(history.rows.map(r=>["GW"+r.round,n1(r.mean),r.actual,n1(r.error)]),["Round","Forecast","Actual","Actual − forecast"]));}else extra.append(el("p","text-xs","No completed forecast comparisons yet."));
   }catch(e){if(root.isConnected&&ticket===generation)extra.replaceChildren(el("p","text-sm text-red-400",e.message||"Advanced intelligence unavailable."));}finally{if(ticket===generation)intelligenceButton.disabled=false;}},20);
  }
  function render(){
   const ticket=++generation;runner.cancel();planner.hidden=mode.value!=="next"||!own;swingBox.hidden=mode.value!=="current";extra.replaceChildren();intelligenceButton.disabled=true;
   output.replaceChildren(el("p","text-xs text-[#aaa]","Running simulation…"));
   runButton.disabled=true;
   // Yield to the browser so the progress label paints before local compute.
   setTimeout(async()=>{try{
    if(!root.isConnected||ticket!==generation)return;
    const plan=readPlan();
    const result=await runner.run("run",data,{mode:mode.value,compareId:compare.value||null,plan,trials:1000,swing:swingPlayer.value?{id:Number(swingPlayer.value),points:Number(swingDelta.value)}:null});
    if(!root.isConnected||ticket!==generation)return;
    const ownRow=result.rows.find(r=>r.id===data.viewerId),rival=result.rows.find(r=>r.id===result.h2h?.id);
    output.replaceChildren();
    append(output,el("p","text-xs text-[#aaa]",result.coverage+"/"+result.eligible+" eligible squads modelled • 1,000 shared-player scenarios. Tied first counts for each tied manager; odds are model estimates, not calibrated probabilities."));
    if(result.coverage!==result.eligible)output.append(el("p","text-xs text-yellow-400","Incomplete squad coverage. Rankings and odds are conditional on managers included."));
    if(ownRow){
      const cards=el("div","dl-sim-grid dl-sim-metrics");
      append(cards,summary("Your projected points",n1(ownRow.mean)),summary("80% scenario range",ownRow.low+"–"+ownRow.high),summary("Chance of joint / outright first",pct(ownRow.win)),summary("Projected top-three chance",pct(ownRow.top3)));
      if(mode.value==="next")append(cards,summary("Plan vs unchanged squad",(result.delta>=0?"+":"")+n1(result.delta)+" pts"),summary("Assumed net after transfer hits",n1(ownRow.mean-ownRow.hit)));
      output.append(cards);
      if(mode.value==="current"&&!data.final&&!swingPlayer.value&&result.coverage===result.eligible){
       try{const key="dl_sim_accuracy_v1:"+data.seasonName+":"+data.viewerId;let rows=JSON.parse(localStorage.getItem(key)||"[]");if(!Array.isArray(rows))rows=[];if(!rows.some(r=>r.round===data.round)){rows.push({round:data.round,mean:ownRow.mean,low:ownRow.low,high:ownRow.high,at:data.asOf});localStorage.setItem(key,JSON.stringify(rows.slice(-38)));}}catch{}
      }
    }
    if(result.h2h){
      append(output,el("h3","font-bold","⚔️ RIVAL INTELLIGENCE — "+result.h2h.name),el("p","text-sm","Win "+pct(result.h2h.win)+" • Draw "+pct(result.h2h.draw)+" • Loss "+pct(result.h2h.loss)+" (after known/assumed hits)"));
      const their=data.squads.find(s=>s.id===result.h2h.id),mine=mode.value==="next"&&plan?engine.scenarioSquad(own,mode.value,plan,data.viewerId,players):own;
      if(mine&&their){const ownIds=new Set(mine.picks.filter(p=>p.position<=11).map(p=>p.element)),otherIds=new Set(their.picks.filter(p=>p.position<=11).map(p=>p.element));
       append(output,el("p","text-xs","Shared starters: "+[...ownIds].filter(id=>otherIds.has(id)).length+" • Your differentials: "+([...ownIds].filter(id=>!otherIds.has(id)).map(names).join(", ")||"None")),el("p","text-xs","Rival differentials: "+([...otherIds].filter(id=>!ownIds.has(id)).map(names).join(", ")||"None")));
      }
    }
    if(result.swing)append(output,el("h3","font-bold","⚡ LIVE RANK SWING"),el("p","text-sm","Projected mean rank #"+n1(result.swing.before)+" → #"+n1(result.swing.after)+" • Your points change: "+n1(result.swing.points)+". Same hypothetical raw return applied to every owner."));
    if(result.threats?.length)append(output,el("h3","font-bold","🚨 THREAT RADAR"),table(result.threats.slice(0,5).map(t=>[t.name,pct(t.beat),t.overtake===null?"—":pct(t.overtake)]),["Rival","Outscore you","Overtake cumulative"]));
    append(output,el("h3","font-bold","🏆 PROJECTED GAMEWEEK RANKINGS"),table(result.rows.map((r,i)=>[i+1,r.name+(r.id===data.viewerId?" (You)":""),r.current??"—",r.remaining,chipLabel(r.chip),n1(r.mean),r.low+"–"+r.high,pct(r.win)]),["#","Manager","Current","Remaining starters","Chip","Projected","80% range","First"]));
    const season=result.rows.filter(r=>Number.isFinite(r.seasonEstimate)).sort((a,b)=>b.seasonEstimate-a.seasonEstimate);
    if(season.length)append(output,el("h3","font-bold","📊 PROJECTED CLASSIC LEAGUE"),el("p","text-xs text-[#aaa]","Estimated cumulative net points from complete saved previous rounds, not the official league table ("+season.length+"/"+result.eligible+" covered)."),table(season.slice(0,10).map((r,i)=>[i+1,r.name,n1(r.seasonEstimate)]),["#","Manager","Est. total"]));
    output.append(el("p","text-xs text-[#aaa]","Model: FPL live points, remaining fixture time, form, points per game, minutes, injury/availability, fixture difficulty, home advantage, attacking involvement, shared team variation, captaincy and autosubs. Unknown future picks and chip eligibility are not inferred. Forecasts may change as official data updates."));
   }catch(e){if(root.isConnected&&ticket===generation)output.replaceChildren(el("p","text-sm text-red-400",e.message||"Simulation failed."));}finally{if(ticket===generation){runButton.disabled=false;intelligenceButton.disabled=false;}}},20);
  }
  mode.onchange=render;compare.onchange=render;swingPlayer.onchange=render;swingDelta.onchange=render;render();
 }catch(e){if(root.isConnected)root.replaceChildren(el("h2","text-xl font-bold","Simulation Lab"),el("p","text-sm text-red-400",e.message||"Data unavailable. Try again after sync."),btn("Retry",()=>window.openClubhouseSimulation(initialMode,compareInitial)));}
};
})();
