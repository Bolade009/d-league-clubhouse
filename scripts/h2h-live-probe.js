'use strict';
// Read-only incident diagnostic. Log only round and match counts, never account data.
const {fetchH2HFixtures}=require('../h2h-fixtures');
const origin='https://fantasy.premierleague.com/api';
const get=async url=>{const r=await fetch(url,{headers:{'User-Agent':'Mozilla/5.0',Accept:'application/json'},signal:AbortSignal.timeout(12000)});if(!r.ok)throw Error('HTTP '+r.status);return r.json()};
(async()=>{
 const boot=await get(origin+'/bootstrap-static/');
 const current=boot.events.find(e=>e.is_current)?.id;
 console.log('OFFICIAL CURRENT ROUND',current);
 const live=await get('https://d-league-clubhouse.onrender.com/api/standings');
 console.log('CLUBHOUSE CURRENT ROUND',live.currentRound?.fpl,'LEAGUE',live.leagueIds?.fplH2h);
 for(const gw of [14,15]){
  const official=await fetchH2HFixtures({leagueId:'346910',gameweek:gw,fetchJSON:get});
  const auto=live.h2hAutoFixtures?.[gw]||{},manual=live.h2hFixtures?.[gw]||{},sync=live.h2hAutoSync?.[gw]||null;
  const manualIds=new Set([...Object.keys(manual),...Object.values(manual).map(String)]);
  const effective=Object.fromEntries(Object.entries(auto).filter(([k,v])=>!manualIds.has(k)&&!manualIds.has(String(v))));
  Object.assign(effective,manual);
  for(const [k,v] of Object.entries(manual))if(v&&!effective[String(v)])effective[String(v)]=k;
  const countDiff=map=>Object.entries(official.fixtures).filter(([k,v])=>String(map[k]||'')!==String(v)).length;
  console.log('ROUND DIAGNOSTIC',JSON.stringify({gw,officialMatches:official.matchCount,autoEntries:Object.keys(auto).length,manualEntries:Object.keys(manual).length,autoMismatches:countDiff(auto),effectiveMismatches:countDiff(effective),sync}));
 }
})().catch(e=>{console.error('Read-only diagnostic failed:',e.message);process.exitCode=1});
