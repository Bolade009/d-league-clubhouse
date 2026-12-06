/* Native Clubhouse Simulation Lab; all hypothetical changes remain in this browser. */
(function(){
"use strict";
const el=(tag,cls,text)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=text;return n;};
const append=(parent,...children)=>{children.forEach(c=>parent.appendChild(c));return parent;};
const btn=(label,click)=>{const n=el("button","py-2 px-3 rounded-xl bg-[#00ff85] text-black font-bold text-sm",label);n.type="button";n.onclick=click;return n;};
const field=(label,input)=>append(el("label","block text-xs text-[#aaa]"),el("span","block mb-1",label),input);
const select=()=>el("select","w-full p-2 rounded-xl bg-[#111] text-white border border-[#333] text-sm");
function options(node,items,selected){node.replaceChildren();for(const [id,name] of items){const o=el("option","",name);o.value=String(id);node.append(o);}if(items.some(x=>String(x[0])===String(selected)))node.value=String(selected);}
const pct=x=>Math.round(100*x)+"%",n1=x=>Number.isFinite(x)?x.toFixed(1):"—";
const chipLabel=x=>({bboost:"Bench Boost","3xc":"Triple Captain",wildcard:"Wildcard",freehit:"Free Hit",manager:"Assistant Manager"}[x]||"None");
const summary=(label,value)=>append(el("div","p-3 rounded-xl bg-[#111] border border-[#333]"),el("div","text-xs text-[#aaa]",label),el("div","text-lg font-black text-[#00ff85]",value));
function table(rows,heads){const t=el("table","w-full text-xs text-left"),h=el("thead","text-[#aaa]"),tr=el("tr");heads.forEach(x=>tr.append(el("th","p-2",x)));h.append(tr);t.append(h);const b=el("tbody");for(const row of rows){const tr=el("tr","border-b border-[#333]");row.forEach(x=>tr.append(el("td","p-2",String(x??"—"))));b.append(tr);}t.append(b);const wrap=el("div","overflow-x-auto");wrap.append(t);return wrap;}
window.openClubhouseSimulation=async function(initialMode="current",compareInitial=null){
 if(currentLeagueMode!=="fpl")return;
 if(!currentManager?.fplPaid){alert("Simulation Lab requires FPL membership.");return;}
 const modal=$("modal"),container=$("modal-content");
 if(!modal||!container)return;
 const root=el("div","space-y-3");container.replaceChildren(root);
 append(root,el("div","text-xl font-black text-[#00ff85]","⚡ CLUBHOUSE SIMULATION LAB"),el("div","text-xs text-[#aaa]","FPL • private what-if analysis • no changes to official points, squads or wallets"),el("p","text-sm","Loading official FPL data…"));
 modal.classList.remove("hidden");modal.classList.add("flex");
 try{
  const data=await fetchJSON("/api/fpl/simulation");if(!root.isConnected)return;
  const engine=window.ClubhouseSimulation;if(!engine)throw Error("Simulation engine is unavailable. Refresh the page.");
  const players=new Map(data.players.map(p=>[p.id,p])),own=data.squads.find(s=>s.id===data.viewerId);
  root.replaceChildren();append(root,el("h2","text-xl font-black text-[#00ff85]","⚡ CLUBHOUSE SIMULATION LAB"),el("p","text-xs text-[#aaa]","Illustrative forecasts, not official results. Each simulation uses shared player performances across managers."));
  const timestamp=el("p","text-xs text-[#aaa]","Squads synced: "+(data.syncAt?new Date(data.syncAt).toLocaleString():"unknown")+" • FPL live feed: "+(data.sourceTimes.live?new Date(data.sourceTimes.live).toLocaleString():"unavailable"));root.append(timestamp);
  const mode=select(),compare=select();options(mode,[["current","Current GW "+data.round],...(data.round<38?[["next","Plan GW "+(data.round+1)]]:[])],initialMode);
  const defaultOpponent=data.h2h.find(p=>p.includes(data.viewerId))?.find(id=>id!==data.viewerId);
  options(compare,[["","Official current H2H opponent / none"],...data.squads.filter(x=>x.id!==data.viewerId).map(x=>[x.id,x.name])],compareInitial||defaultOpponent||"");
  const controls=el("div","grid grid-cols-1 md:grid-cols-2 gap-2");append(controls,field("Simulation mode",mode),field("Compare against a rival",compare));root.append(controls);
  const planner=el("div","space-y-2 p-3 rounded-xl border border-[#333]");root.append(planner);
  const captain=select(),vice=select(),chip=select(),replace=select(),add=select(),swapIn=select(),swapOut=select(),hit=el("input","w-full p-2 bg-[#111] rounded-xl border border-[#333] text-white");
  hit.type="number";hit.min="0";hit.max="40";hit.step="4";hit.value="0";
  const names=id=>players.get(id)?.name||"Player "+id;
  const ownPicks=(own?.picks||[]).slice().sort((a,b)=>a.position-b.position);
  options(replace,[["","No transfer"],...ownPicks.map(p=>[p.element,names(p.element)])],"");
  options(chip,[["","No chip"],["bboost","Bench Boost (hypothetical)"],["3xc","Triple Captain (hypothetical)"]],"");
  const planControls=el("div","grid grid-cols-1 md:grid-cols-2 gap-2");
  append(planControls,field("Replace player (optional)",replace),field("Bring in same-position player",add),field("Bench → starter (optional)",swapIn),field("Starter → bench",swapOut),field("Captain",captain),field("Vice-captain",vice),field("Test chip",chip),field("Assumed transfer deduction",hit));
  append(planner,el("h3","font-bold text-[#00ff85]","YOUR PRIVATE GW PLAN"),el("p","text-xs text-[#aaa]","Your last synced squad is the starting point. Rival squads are held unchanged; no assumption that any previously used chip is still available. Transfer cost and budget legality must be checked on FPL."),planControls);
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
  const output=el("div","space-y-3");const runButton=btn("Run 1,000 scenarios",()=>render());root.append(runButton,output);
  function render(){
   planner.classList.toggle("hidden",mode.value!=="next"||!own);
   output.replaceChildren(el("p","text-xs text-[#aaa]","Running simulation…"));
   runButton.disabled=true;
   // Yield to the browser so the progress label paints before local compute.
   setTimeout(()=>{try{
    if(!root.isConnected)return;
    let plan=null;if(mode.value==="next"&&own){if(Boolean(replace.value)!==Boolean(add.value)||Boolean(swapIn.value)!==Boolean(swapOut.value))throw Error("Complete both fields of any transfer or lineup swap.");
     plan={replace:Number(replace.value),add:Number(add.value),swapIn:Number(swapIn.value),swapOut:Number(swapOut.value),captain:Number(captain.value),vice:Number(vice.value),chip:chip.value,hit:Number(hit.value)};}
    const result=engine.run(data,{mode:mode.value,compareId:compare.value||null,plan,trials:1000});
    const ownRow=result.rows.find(r=>r.id===data.viewerId),rival=result.rows.find(r=>r.id===result.h2h?.id);
    output.replaceChildren();
    append(output,el("p","text-xs text-[#aaa]",result.coverage+"/"+result.eligible+" eligible squads modelled • 1,000 shared-player scenarios. Tied first counts for each tied manager; odds are model estimates, not calibrated probabilities."));
    if(result.coverage!==result.eligible)output.append(el("p","text-xs text-yellow-400","Incomplete squad coverage. Rankings and odds are conditional on managers included."));
    if(ownRow){
      const cards=el("div","grid grid-cols-2 gap-2");
      append(cards,summary("Your projected points",n1(ownRow.mean)),summary("80% scenario range",ownRow.low+"–"+ownRow.high),summary("Chance of joint / outright first",pct(ownRow.win)),summary("Projected top-three chance",pct(ownRow.top3)));
      if(mode.value==="next")append(cards,summary("Plan vs unchanged squad",(result.delta>=0?"+":"")+n1(result.delta)+" pts"),summary("Assumed net after transfer hits",n1(ownRow.mean-ownRow.hit)));
      output.append(cards);
    }
    if(result.h2h){
      append(output,el("h3","font-bold","⚔️ RIVAL INTELLIGENCE — "+result.h2h.name),el("p","text-sm","Win "+pct(result.h2h.win)+" • Draw "+pct(result.h2h.draw)+" • Loss "+pct(result.h2h.loss)+" (after known/assumed hits)"));
      const their=data.squads.find(s=>s.id===result.h2h.id),mine=mode.value==="next"&&plan?engine.scenarioSquad(own,mode.value,plan,data.viewerId,players):own;
      if(mine&&their){const ownIds=new Set(mine.picks.filter(p=>p.position<=11).map(p=>p.element)),otherIds=new Set(their.picks.filter(p=>p.position<=11).map(p=>p.element));
       append(output,el("p","text-xs","Shared starters: "+[...ownIds].filter(id=>otherIds.has(id)).length+" • Your differentials: "+([...ownIds].filter(id=>!otherIds.has(id)).map(names).join(", ")||"None")),el("p","text-xs","Rival differentials: "+([...otherIds].filter(id=>!ownIds.has(id)).map(names).join(", ")||"None")));
      }
    }
    append(output,el("h3","font-bold","🏆 PROJECTED GAMEWEEK RANKINGS"),table(result.rows.map((r,i)=>[i+1,r.name+(r.id===data.viewerId?" (You)":""),r.current??"—",r.remaining,chipLabel(r.chip),n1(r.mean),r.low+"–"+r.high,pct(r.win)]),["#","Manager","Current","Remaining starters","Chip","Projected","80% range","First"]));
    const season=result.rows.filter(r=>Number.isFinite(r.seasonEstimate)).sort((a,b)=>b.seasonEstimate-a.seasonEstimate);
    if(season.length)append(output,el("h3","font-bold","📊 PROJECTED CLASSIC LEAGUE"),el("p","text-xs text-[#aaa]","Estimated cumulative net points from complete saved previous rounds, not the official league table ("+season.length+"/"+result.eligible+" covered)."),table(season.slice(0,10).map((r,i)=>[i+1,r.name,n1(r.seasonEstimate)]),["#","Manager","Est. total"]));
    output.append(el("p","text-xs text-[#aaa]","Model: FPL live points, remaining fixture time, form, points per game, minutes, injury/availability, fixture difficulty, home advantage, attacking involvement, shared team variation, captaincy and autosubs. Unknown future picks and chip eligibility are not inferred. Forecasts may change as official data updates."));
   }catch(e){output.replaceChildren(el("p","text-sm text-red-400",e.message||"Simulation failed."));}finally{runButton.disabled=false;}},20);
  }
  mode.onchange=render;compare.onchange=render;render();
 }catch(e){if(root.isConnected)root.replaceChildren(el("h2","text-xl font-bold","Simulation Lab"),el("p","text-sm text-red-400",e.message||"Data unavailable. Try again after sync."),btn("Retry",()=>window.openClubhouseSimulation(initialMode,compareInitial)));}
};
})();
