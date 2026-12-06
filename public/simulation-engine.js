(function(root,factory){const api=factory();if(typeof module==="object"&&module.exports)module.exports=api;else root.ClubhouseSimulation=api;})(typeof globalThis!=="undefined"?globalThis:this,function(){
"use strict";
const clamp=(n,a,b)=>Math.max(a,Math.min(b,n)),num=(n,d=0)=>Number.isFinite(n)?n:d;
function rng(seed){let n=seed>>>0;return()=>{n=(n+0x6D2B79F5)>>>0;let t=Math.imul(n^(n>>>15),1|n);t^=t+Math.imul(t^(t>>>7),61|t);return ((t^(t>>>14))>>>0)/4294967296;};}
const normal=r=>Math.sqrt(-2*Math.log(Math.max(1e-9,r())))*Math.cos(2*Math.PI*r());
function complete(s,players){const p=s.picks||[];return p.length===15&&new Set(p.map(x=>x.element)).size===15&&new Set(p.map(x=>x.position)).size===15&&p.every(x=>players.has(x.element)&&x.position>=1&&x.position<=15&&Number.isInteger(x.position)&&Number.isInteger(x.multiplier)&&x.multiplier>=0&&x.multiplier<=3);}
function makePlayerModels(data,mode,now){
 const next=mode==="next",fixtures=next?data.nextFixtures:data.fixtures,live=new Map((data.live||[]).map(x=>[x.id,x]));
 if(!Array.isArray(fixtures)||!fixtures.length||(!next&&!data.live))throw Error("Official fixture or live player data unavailable.");
 const byTeam=new Map();
 for(const f of fixtures){for(const [id,home,diff] of [[f.home,true,f.homeDifficulty],[f.away,false,f.awayDifficulty]]){if(!byTeam.has(id))byTeam.set(id,[]);byTeam.get(id).push({f,home,diff});}}
 return new Map(data.players.map(p=>{
  const l=live.get(p.id),base=next?0:num(l?.points),played=!next&&num(l?.minutes)>0;
  const games=(byTeam.get(p.team)||[]).filter(({f})=>next||!(f.finished||f.provisional)).map(({f,home,diff})=>{
   let fraction=1;
   if(!next&&f.started){const elapsed=(now-Date.parse(f.kickoff))/60000;fraction=Number.isFinite(elapsed)?clamp(1-elapsed/110,.05,1):.5;}
   const ppg=clamp(num(p.ppg,2.5),0,10),form=clamp(num(p.form,ppg),0,12);
   const rate=clamp(.65*ppg+.35*form,.6,10);
   const startRate=clamp(num(p.minutes)/(90*Math.max(1,data.round-1)),.05,.99);
   const official=next?p.chanceNext:p.chanceThis;
   let availability=Number.isFinite(official)?clamp(official/100,0,1):(["i","s","u","n"].includes(p.status)?0:p.status==="d"?.65:1);
   if(!next&&f.started&&played)availability=1;
   const play=(!next&&f.started&&played)?1:clamp((.18+.82*startRate)*availability,0,1);
   const modifier=(1+(home?.06:-.06))*(1-.11*(clamp(num(diff,3),1,5)-3));
   const mean=clamp(rate*modifier*(.85+.15*clamp(num(p.xgi90,0)*2+1,.8,2)),.25,12);
   return {fraction,play,mean,team:p.team,started:f.started&&!next,fixture:f.id};
  });
  return [p.id,{base,played,games,type:p.type}];
 }));
}
// Per-player random stream keeps an unchanged player identical across candidate plans.
function sampleDraw(models,ids,seed,index){
 const draw=new Map(),teamShock=new Map();
 for(const id of ids){
  const m=models.get(id);if(!m)continue;
  const rand=rng((seed^Math.imul(index+1,0x9e3779b1)^Math.imul(id,0x85ebca6b))>>>0);
  let points=m.base,played=m.played;
  for(const g of m.games){
   if(rand()>=g.play)continue;played=true;
   const key=g.fixture+":"+g.team;
   if(!teamShock.has(key))teamShock.set(key,normal(rng((seed^Math.imul(index+1,0x9e3779b1)^Math.imul(g.fixture,0x27d4eb2d)^Math.imul(g.team,0x165667b1))>>>0)));
   const sd=Math.max(1.8,Math.sqrt(g.mean)*1.4);
   points+=Math.round(clamp(g.mean*g.fraction+sd*Math.sqrt(g.fraction)*(.82*normal(rand)+.35*teamShock.get(key)),-3,25));
  }
  draw.set(id,{points,played});
 }
 return draw;
}
function lineupScore(s,draw,mode){
 if(mode==="current"&&s.final&&Number.isFinite(s.points))return s.points;
 const picks=s.picks.slice().sort((a,b)=>a.position-b.position),chip=s.chip||null;
 const starters=picks.filter(p=>p.position<=11),bench=picks.filter(p=>p.position>11);
 const appears=p=>draw.get(p.element)?.played===true,pts=p=>num(draw.get(p.element)?.points);
 const counts={1:0,2:0,3:0,4:0};
 starters.forEach(p=>counts[p.type]=(counts[p.type]||0)+1);
 const selected=starters.filter(appears);
 if(chip==="bboost")selected.push(...bench.filter(appears));
 else {
  const used=new Set();
  for(const absent of starters.filter(p=>!appears(p))){
   const sub=bench.find(p=>!used.has(p.element)&&appears(p)&&(absent.type===1?p.type===1:p.type!==1&&
     (p.type===absent.type||((counts[absent.type]||0)>({2:3,3:2,4:1}[absent.type]||0)&&(counts[p.type]||0)<({2:5,3:5,4:3}[p.type]||0)))));
   if(sub){selected.push(sub);used.add(sub.element);counts[absent.type]--;counts[sub.type]++;}
  }
 }
 const captain=picks.find(p=>p.multiplier>1),vice=picks.find(p=>p.isVice);
 const activeCap=captain&&selected.includes(captain)?captain:vice&&selected.includes(vice)?vice:null;
 return selected.reduce((sum,p)=>sum+pts(p),0)+(activeCap?pts(activeCap)*(chip==="3xc"?2:1):0);
}
function scenarioSquad(s,mode,plan,viewerId,players){
 if(mode==="current")return s;
 const base=s.planningPicks||s.picks;
 let picks=base.map(p=>({...p,multiplier:p.position<=11?1:0})),previous=base.find(p=>p.multiplier>1)?.element;
 if(s.id!==viewerId||!plan){const cap=picks.find(p=>p.element===previous&&p.position<=11);if(cap)cap.multiplier=2;return {...s,picks,chip:null,transferCost:0,final:false};}
 if(plan.replace&&plan.add){const old=picks.find(p=>p.element===plan.replace),added=players.get(plan.add);if(!old||!added||added.type!==old.type||picks.some(p=>p.element===added.id))throw Error("Choose a same-position player not already in your squad.");const teamCount=picks.filter(p=>p.element!==old.element&&players.get(p.element)?.team===added.team).length;if(teamCount>=3)throw Error("This transfer exceeds the three-player club limit.");if(previous===old.element)previous=added.id;old.element=added.id;old.isVice=false;}
 if(plan.swapIn&&plan.swapOut){const a=picks.find(p=>p.element===plan.swapIn&&p.position>11),b=picks.find(p=>p.element===plan.swapOut&&p.position<=11);if(!a||!b)throw Error("Choose a bench player and a starter.");const pos=a.position;a.position=b.position;b.position=pos;const counts=[1,2,3,4].map(t=>picks.filter(p=>p.position<=11&&p.type===t).length);if(counts[0]!==1||counts[1]<3||counts[1]>5||counts[2]<2||counts[2]>5||counts[3]<1||counts[3]>3)throw Error("That swap creates an invalid FPL formation.");picks.forEach(p=>p.multiplier=p.position<=11?1:0);}
 const captain=plan.captain||previous;const cap=picks.find(p=>p.element===captain&&p.position<=11);
 if(!cap)throw Error("Choose a captain from your starting XI.");
 const vice=plan.vice? picks.find(p=>p.element===plan.vice&&p.position<=11&&p.element!==captain):null;
 if(plan.vice&&!vice)throw Error("Choose a different starting vice-captain.");
 if(plan.vice)picks.forEach(p=>p.isVice=p===vice);
 else picks.forEach(p=>{if(p===cap)p.isVice=false;});
 const chip=["bboost","3xc"].includes(plan.chip)?plan.chip:null;
 cap.multiplier=chip==="3xc"?3:2;
 return {...s,picks,chip,transferCost:Math.max(0,Math.min(40,num(plan.hit))),final:false};
}
function run(data,{mode="current",viewerId=data.viewerId,plan=null,compareId=null,swing=null,trials=1000,seed=20261206,now=Date.parse(data.asOf)}={}){
 if(!["current","next"].includes(mode)||mode==="next"&&data.round===38)throw Error("No next gameweek available.");
 trials=clamp(Math.floor(trials),100,3000);
 const players=new Map(data.players.map(p=>[p.id,p])),models=makePlayerModels(data,mode,now);
 const liveIds=new Set((data.live||[]).filter(p=>Number.isFinite(p.points)&&Number.isFinite(p.minutes)).map(p=>p.id));
 const valid=data.squads.filter(s=>(complete(mode==="next"&&s.planningPicks?{...s,picks:s.planningPicks}:s,players)&&(mode==="next"?(s.chip!=="freehit"||!!s.planningPicks):s.picks.every(p=>liveIds.has(p.element))))||(mode==="current"&&s.final&&Number.isFinite(s.points)));
 if(!valid.length)throw Error("No complete eligible squads yet. Try after the next Clubhouse sync.");
 const squads=valid.map(s=>scenarioSquad(s,mode,plan,viewerId,players));
 const allIds=new Set(squads.flatMap(s=>s.picks.map(p=>p.element))),rand=rng(seed),samples=new Map(squads.map(s=>[s.id,{s,values:[],wins:0,top3:0,rank:0}]));
 const own=squads.find(s=>s.id===viewerId),opponentId=compareId&&compareId!==viewerId?compareId:mode==="current"?data.h2h?.find(pair=>pair.includes(viewerId))?.find(id=>id!==viewerId):null;
 const opponent=squads.find(s=>s.id===opponentId);let h2h={win:0,draw:0,loss:0},baselineTotal=0,swingRank=0,swingPoints=0;const threats=new Map(squads.filter(s=>s.id!==viewerId).map(s=>[s.id,{id:s.id,name:s.name,beat:0,overtake:0,eligible:0}]));
 const baseline=own&&mode==="next"?scenarioSquad(valid.find(s=>s.id===viewerId),mode,null,viewerId,players):null;
 if(baseline)baseline.picks.forEach(p=>allIds.add(p.element));
 for(let i=0;i<trials;i++){
  const draw=sampleDraw(models,allIds,seed,i);
  const rows=squads.map(s=>({id:s.id,points:lineupScore(s,draw,mode)})).sort((a,b)=>b.points-a.points);
  const best=rows[0].points;
  for(const row of rows){const r=samples.get(row.id),rank=1+rows.filter(x=>x.points>row.points).length;r.values.push(row.points);r.rank+=rank;if(row.points===best)r.wins++;if(rank<=3)r.top3++;}
  if(own&&opponent){const a=rows.find(r=>r.id===own.id).points-own.transferCost,b=rows.find(r=>r.id===opponent.id).points-opponent.transferCost;h2h[a>b?"win":a<b?"loss":"draw"]++;}
  if(baseline)baselineTotal+=lineupScore(baseline,draw,mode);
  if(own){
   const ownPoints=rows.find(r=>r.id===own.id).points;
   for(const row of rows){const t=threats.get(row.id);if(!t)continue;const rival=samples.get(row.id).s;t.beat+=Number(row.points>ownPoints);
    if(Number.isFinite(own.priorTotal)&&Number.isFinite(rival.priorTotal)){
     const ownPrev=own.priorTotal+(mode==="next"?num(own.points)-num(data.squads.find(x=>x.id===own.id)?.transferCost):0);
     const rivalPrev=rival.priorTotal+(mode==="next"?num(rival.points)-num(data.squads.find(x=>x.id===rival.id)?.transferCost):0);
     if(rivalPrev<=ownPrev){t.eligible++;t.overtake+=Number(rivalPrev+row.points-rival.transferCost>ownPrev+ownPoints-own.transferCost);}
    }
   }
   if(mode==="current"&&!data.final&&swing&&draw.has(swing.id)&&models.get(swing.id)?.games.length){
    const original=draw.get(swing.id);draw.set(swing.id,{points:original.points+clamp(num(swing.points),-10,20),played:true});
    const ownAfter=lineupScore(own,draw,mode);swingRank+=1+squads.filter(x=>x.id!==own.id&&lineupScore(x,draw,mode)>ownAfter).length;swingPoints+=ownAfter-ownPoints;draw.set(swing.id,original);
   }
  }
 }
 const q=(a,f)=>a[Math.floor((a.length-1)*f)];
 const rows=[...samples.values()].map(r=>{const v=r.values.sort((a,b)=>a-b),p=r.s;return {id:p.id,name:p.name,club:p.club,current:mode==="current"?p.points:null,mean:v.reduce((a,b)=>a+b,0)/trials,low:q(v,.1),high:q(v,.9),win:r.wins/trials,top3:r.top3/trials,rank:r.rank/trials,chip:p.chip,remaining:p.picks.filter(x=>models.get(x.element)?.games.length&&x.position<=11).length,priorTotal:p.priorTotal,seasonEstimate:Number.isFinite(p.priorTotal)&&(mode==="current"||Number.isFinite(p.points))?p.priorTotal+(mode==="next"?p.points-num(data.squads.find(x=>x.id===p.id)?.transferCost):0)+v.reduce((a,b)=>a+b,0)/trials-p.transferCost:null,hit:p.transferCost};}).sort((a,b)=>b.mean-a.mean);
 const ownRow=rows.find(r=>r.id===viewerId);
 return {rows,coverage:valid.length,eligible:data.eligibleCount,trialCount:trials,h2h:opponent?{name:opponent.name,id:opponent.id,win:h2h.win/trials,draw:h2h.draw/trials,loss:h2h.loss/trials}:null,baseline:baseline?baselineTotal/trials:null,delta:baseline&&ownRow?ownRow.mean-baselineTotal/trials:null,threats:[...threats.values()].map(t=>({...t,beat:t.beat/trials,overtake:t.eligible?t.overtake/t.eligible:null})).sort((a,b)=>(b.overtake??-1)-(a.overtake??-1)||b.beat-a.beat),swing:ownRow&&swingRank?{before:ownRow.rank,after:swingRank/trials,points:swingPoints/trials}:null};
}
return {run,lineupScore,scenarioSquad,makePlayerModels,sampleDraw,complete};
});
