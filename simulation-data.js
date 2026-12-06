"use strict";
// Read-only, allowlisted simulation input. No store writes, balances, credentials, or prediction votes.
function simulationSquads(s,round){
 const paid=new Set((s.payments||[]).filter(x=>x.competition==="fpl"&&x.status==="confirmed").map(x=>x.managerId));
 return (s.managers||[]).filter(m=>paid.has(m.id)&&/^[1-9]\d*$/.test(String(m.fpl?.teamId||""))&&!m.isAdmin).map(m=>{
  const rows=(s.scores||[]).filter(x=>x.managerId===m.id&&x.competition==="fpl"&&Number(x.round)===round&&!x.simulated);
  const sc=rows.length===1?rows[0]:null;
  const picks=(sc?.picks||sc?.extra?.picks||[]).map(x=>({element:Number(x.element),position:Number(x.position),type:Number(x.type),multiplier:Number(x.multiplier),points:Number.isFinite(x.points)?x.points:null,isVice:x.is_vice_captain===true||x.isVice===true}));
  const prior=(s.scores||[]).filter(x=>x.managerId===m.id&&x.competition==="fpl"&&Number(x.round)<round&&x.isFinal&&x.source==="official-fpl"&&!x.simulated&&Number.isFinite(x.points));
  return {id:m.id,name:String(m.displayName||"Manager").slice(0,100),club:String(m.fplClubName||"").slice(0,100),teamId:String(m.fpl.teamId),
   points:Number.isFinite(sc?.points)?sc.points:null,source:sc?.source||null,final:sc?.isFinal===true&&sc?.source==="official-fpl",updatedAt:sc?.updatedAt||null,
   chip:sc?.activeChip||sc?.extra?.activeChip||null,transferCost:Math.max(0,Number(sc?.transferCost)||0),picks,
   priorTotal:prior.length===round-1&&new Set(prior.map(x=>Number(x.round))).size===round-1?prior.reduce((n,x)=>n+x.points-Math.max(0,Number(x.transferCost)||0),0):null};
 });
}
function makeSimulationProvider({fetchJSON,base,ttl=120000,clock=Date.now}){
 const cache=new Map(),inflight=new Map();
 async function get(key,path){
  const c=cache.get(key);if(c&&clock()-c.at<ttl)return c;
  if(inflight.has(key))return inflight.get(key);
  const work=(async()=>{const data=await fetchJSON(base+path,6000);if(data&&!data.detail){const next={data,at:clock()};cache.set(key,next);return next;}return c&&clock()-c.at<900000?c:null;})().finally(()=>inflight.delete(key));
  inflight.set(key,work);return work;
 }
 return async function snapshot(s,viewerId){
  const round=Number(s.settings?.currentRound?.fpl);
  if(!Number.isInteger(round)||round<1||round>38)throw Error("Current FPL gameweek unavailable");
  const requests=[get("bootstrap","/bootstrap-static/"),get("fixtures:"+round,"/fixtures/?event="+round),get("live:"+round,"/event/"+round+"/live/")];
  if(round<38)requests.push(get("fixtures:"+(round+1),"/fixtures/?event="+(round+1)));
  const [boot,fixtures,live,next]=await Promise.all(requests);
  if(!Array.isArray(boot?.data?.elements)||!Array.isArray(boot?.data?.teams)||!Array.isArray(boot?.data?.events)||!Array.isArray(fixtures?.data)||!fixtures.data.length||fixtures.data.some(f=>Number(f.event)!==round))throw Error("Official FPL fixture and player data unavailable. Try again.");
  const current=boot.data.events.find(e=>e.is_current===true);
  if(current&&Number(current.id)!==round)throw Error("Clubhouse gameweek is awaiting sync. Try again after the normal refresh.");
  const players=boot.data.elements.map(p=>({id:p.id,name:String(p.web_name||"Player").slice(0,80),team:p.team,type:p.element_type,form:Number(p.form),ppg:Number(p.points_per_game),minutes:p.minutes,starts:p.starts,status:p.status,chanceNext:p.chance_of_playing_next_round,chanceThis:p.chance_of_playing_this_round,cost:p.now_cost,xgi90:Number(p.expected_goal_involvements_per_90),xgc90:Number(p.expected_goals_conceded_per_90)}));
  const safeFixtures=d=>Array.isArray(d)?d.map(f=>({id:f.id,event:f.event,home:f.team_h,away:f.team_a,homeDifficulty:f.team_h_difficulty,awayDifficulty:f.team_a_difficulty,started:f.started===true,finished:f.finished===true,provisional:f.finished_provisional===true,kickoff:f.kickoff_time,minutes:f.minutes})):null;
  const teams=boot.data.teams.map(t=>({id:t.id,name:t.short_name||t.name}));
  const liveRows=Array.isArray(live?.data?.elements)?live.data.elements.map(x=>({id:x.id,points:x.stats?.total_points,minutes:x.stats?.minutes})):null;
  const squads=simulationSquads(s,round);const byTeam=new Map(squads.map(m=>[m.teamId,m.id]));
  const saved=s.settings?.h2hAutoFixtures?.[round]||{},pairs=[],seen=new Set();
  for(const [a,b] of Object.entries(saved)){const ma=byTeam.get(String(a)),mb=byTeam.get(String(b));if(!ma||!mb||ma===mb)continue;const k=[ma,mb].sort().join("|");if(seen.has(k))continue;seen.add(k);pairs.push([ma,mb]);}
  const event=boot.data.events.find(e=>Number(e.id)===round);
  return {round,viewerId,asOf:new Date(clock()).toISOString(),syncAt:s.settings?.lastSyncAt||null,sourceTimes:{players:boot.at,fixtures:fixtures.at,live:live?.at||null,next:next?.at||null},
   final:event?.finished===true&&event?.data_checked!==false,players,teams,fixtures:safeFixtures(fixtures.data),nextFixtures:Array.isArray(next?.data)&&next.data.every(f=>Number(f.event)===round+1)?safeFixtures(next.data):null,live:liveRows,squads:squads.map(({teamId,...m})=>m),h2h:pairs,eligibleCount:(s.managers||[]).filter(m=>(s.payments||[]).some(p=>p.managerId===m.id&&p.competition==="fpl"&&p.status==="confirmed")).length};
 };
}
module.exports={simulationSquads,makeSimulationProvider};
