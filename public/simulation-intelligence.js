(function(root,factory){const api=factory(typeof module==="object"&&module.exports?require("./simulation-engine"):root.ClubhouseSimulation);if(typeof module==="object"&&module.exports)module.exports=api;else root.ClubhouseIntelligence=api;})(typeof globalThis!=="undefined"?globalThis:this,function(E){
"use strict";
const avg=a=>a.reduce((n,x)=>n+x,0)/Math.max(1,a.length),seed=20261206;
const names=(data)=>new Map(data.players.map(p=>[p.id,p]));
function expected(model){return model?model.base+model.games.reduce((n,g)=>n+g.mean*g.play*g.fraction,0):0;}
function analyze(data,{plan=null,maxPrice=null,outId=null,hit=0,trials=180}={}){
 if(data.round>=38||!data.nextFixtures?.length)return null;
 const players=names(data),own=data.squads.find(s=>s.id===data.viewerId);
 if(!own||own.chip==="freehit"&&!own.planningPicks||!E.complete({...own,picks:own.planningPicks||own.picks},players))return null;
 trials=Math.max(100,Math.min(250,trials));
 const base=E.scenarioSquad(own,"next",null,own.id,players),planned=E.scenarioSquad(own,"next",plan,own.id,players);
 const models=E.makePlayerModels(data,"next",Date.parse(data.asOf)),ids=new Set([...base.picks,...planned.picks].map(p=>p.element));
 const starter=planned.picks.filter(p=>p.position<=11),captain=planned.picks.find(p=>p.multiplier>1);
 const variants=starter.flatMap(p=>starter.filter(v=>v.element!==p.element).map(v=>({id:p.element,vice:v.element,team:{...planned,picks:planned.picks.map(x=>({...x,multiplier:x.element===p.element?(planned.chip==="3xc"?3:2):x.position<=11?1:0,isVice:x.element===v.element}))},sum:0})));
 // Shortlist legal replacements by expected raw points; only verified by user-entered maximum purchase price.
 const moves=[];
 if(Number.isFinite(maxPrice)&&maxPrice>0){
  for(const out of planned.picks.filter(p=>!outId||p.element===outId)){
   const old=players.get(out.element);
   const possible=data.players.filter(p=>p.type===old.type&&Number.isFinite(p.cost)&&p.cost<=maxPrice*10&&!planned.picks.some(x=>x.element===p.id)&&planned.picks.filter(x=>x.element!==out.element&&players.get(x.element)?.team===p.team).length<3);
   possible.sort((a,b)=>expected(models.get(b.id))-expected(models.get(a.id)));
   for(const p of possible.slice(0,2)){
    const team={...planned,picks:planned.picks.map(x=>x.element===out.element?{...x,element:p.id}:x)};
    moves.push({out:out.element,in:p.id,cost:p.cost/10,rough:expected(models.get(p.id))-expected(models.get(out.element)),team,values:[]});
   }
  }
 }
 moves.sort((a,b)=>b.rough-a.rough);const candidates=moves.slice(0,12);candidates.forEach(m=>ids.add(m.in));
 let baseline=0;
 for(let i=0;i<trials;i++){
  const draw=E.sampleDraw(models,ids,seed,i);
  baseline+=E.lineupScore(planned,draw,"next");
  for(const v of variants)v.sum+=E.lineupScore(v.team,draw,"next");
  for(const m of candidates)m.values.push(E.lineupScore(m.team,draw,"next"));
 }
 baseline/=trials;
 const ranked=variants.map(v=>({id:v.id,name:players.get(v.id)?.name,vice:players.get(v.vice)?.name,points:v.sum/trials,gain:v.sum/trials-baseline})).sort((a,b)=>b.points-a.points),seen=new Set(),captains=ranked.filter(v=>!seen.has(v.id)&&seen.add(v.id));
 const transfers=candidates.map(m=>({out:m.out,in:m.in,outName:players.get(m.out)?.name,inName:players.get(m.in)?.name,cost:m.cost,gain:avg(m.values)-baseline-hit})).sort((a,b)=>b.gain-a.gain);
 const horizon=[];
 for(const [gw,fixtures] of Object.entries(data.horizons||{}).sort((a,b)=>Number(a[0])-Number(b[0]))){
  if(!Array.isArray(fixtures)||!fixtures.length)continue;
  const model=E.makePlayerModels({...data,nextFixtures:fixtures},"next",Date.parse(data.asOf));
  const plain={...planned,chip:null,picks:planned.picks.map(p=>({...p,multiplier:p.multiplier>1?2:p.position<=11?1:0}))};
  const bb={...plain,chip:"bboost"},tc={...plain,chip:"3xc"};
  let a=0,b=0,c=0;
  for(let i=0;i<trials;i++){const draw=E.sampleDraw(model,new Set(plain.picks.map(p=>p.element)),seed+Number(gw),i);a+=E.lineupScore(plain,draw,"next");b+=E.lineupScore(bb,draw,"next");c+=E.lineupScore(tc,draw,"next");}
  horizon.push({gw:Number(gw),points:a/trials,bb:(b-a)/trials,tc:(c-a)/trials});
 }
 return {baseline,captains,transfers,horizon,chipHistory:data.viewerHistory||[],trials,cap:captain?.element};
}
function awardMetric(s,draw,category){
 const points=p=>draw.get(p.element)?.points??0,picks=s.picks;
 if(category==="cap-clutch"){
  const cap=picks.find(p=>p.multiplier>1),vice=picks.find(p=>p.isVice);
  const active=cap&&draw.get(cap.element)?.played?cap:vice&&draw.get(vice.element)?.played?vice:null;
  return active?points(active):0;
 }
 if(category==="bench-bandit")return picks.filter(p=>p.position>11).reduce((n,p)=>n+points(p),0);
 const type={"clean-king":2,"mid-maestro":3,"fwd-fury":4}[category];
 if(type)return picks.filter(p=>p.type===type).reduce((n,p)=>n+points(p),0);
 const total=E.lineupScore(s,draw,"current");return category==="chip-wizard"&&s.chip?total*1.4:total;
}
function awards(data,trials=250){
 if(!data.live||!data.fixtures?.length)return {contests:[],predictions:[]};
 const players=names(data),live=new Set(data.live.filter(p=>Number.isFinite(p.points)&&Number.isFinite(p.minutes)).map(p=>p.id));
 const valid=new Map(data.squads.filter(s=>E.complete(s,players)&&s.picks.every(p=>live.has(p.element))).map(s=>[s.id,s]));
 const models=E.makePlayerModels(data,"current",Date.parse(data.asOf));
 const contests=(data.contests||[]).filter(c=>c.ids.length>0&&c.ids.every(id=>valid.has(id))&&!(c.kind==="Sponsored award"&&c.ids.length!==data.eligibleCount)).map(c=>({...c,counts:new Map(c.ids.map(id=>[id,0]))}));
 const predictions=(data.predictions||[]).filter(p=>p.choices.length&&p.choices.every(c=>live.has(c.id)&&players.has(c.id))).map(p=>({...p,counts:new Map(p.choices.map(c=>[c.id,0])),ownCorrect:0}));
 const ids=new Set([...contests.flatMap(c=>c.ids.flatMap(id=>valid.get(id).picks.map(p=>p.element))),...predictions.flatMap(p=>p.choices.map(c=>c.id))]);
 for(let i=0;i<trials;i++){
  const draw=E.sampleDraw(models,ids,seed,i);
  for(const c of contests){const scores=c.ids.map(id=>[id,awardMetric(valid.get(id),draw,c.category)]),max=Math.max(...scores.map(x=>x[1]));for(const [id,v] of scores)if(v===max)c.counts.set(id,c.counts.get(id)+1);}
  for(const p of predictions){const max=Math.max(...p.choices.map(c=>draw.get(c.id).points));const tied=p.choices.filter(c=>draw.get(c.id).points===max);for(const c of tied)p.counts.set(c.id,p.counts.get(c.id)+1);if(p.votes?.some(v=>v.eligible&&tied.some(c=>c.label===v.answer)))p.ownCorrect++;}
 }
 return {contests:contests.map(c=>({kind:c.kind,category:c.category,prize:c.prize,leaders:[...c.counts].map(([id,n])=>({id,name:valid.get(id).name,prob:n/trials})).sort((a,b)=>b.prob-a.prob)})),
 predictions:predictions.map(p=>({title:p.title,prize:p.prize,own:p.votes?.some(v=>v.eligible)?p.ownCorrect/trials:null,leaders:p.choices.map(c=>({name:c.label,prob:p.counts.get(c.id)/trials})).sort((a,b)=>b.prob-a.prob).slice(0,5)}))};
}
// Browser-local accuracy history. No tracking payloads, no server persistence, no retrospective forecast fabrication.
function accuracy(records,actuals){
 const verified=new Map();for(const row of actuals||[]){if(!Number.isFinite(row.points)||!Number.isInteger(row.round))continue;if(verified.has(row.round))verified.set(row.round,null);else verified.set(row.round,row.points);}
 const matched=(records||[]).filter(r=>Number.isFinite(r.mean)&&Number.isFinite(verified.get(r.round))).map(r=>({...r,actual:verified.get(r.round),error:verified.get(r.round)-r.mean}));
 return {count:matched.length,mae:matched.length?avg(matched.map(r=>Math.abs(r.error))):null,bias:matched.length?avg(matched.map(r=>r.error)):null,coverage:matched.length?avg(matched.map(r=>Number(r.actual>=r.low&&r.actual<=r.high))):null,rows:matched};
}
return {analyze,awards,awardMetric,accuracy};
});
