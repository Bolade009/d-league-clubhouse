'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {probe,fetchFpl,FeedUnavailable}=require('../scripts/h2h-live-probe');

test('H2H probe follows official current GW, not obsolete fixed rounds',async()=>{
  const calls=[];
  const result=await probe({leagueId:'123',fetchJSON:async url=>{
    calls.push(url);
    if(url.includes('bootstrap-static'))return {events:[{id:9},{id:14,is_current:true}]};
    if(url.includes('/standings/'))return {standings:{results:[{},{}]}};
    return {has_next:false,results:[{event:14,entry_1_entry:1,entry_2_entry:2}]};
  }});
  assert.equal(result.status,'verified');assert.equal(result.gw,14);assert.equal(result.matches,1);
  assert.ok(calls.some(url=>url.includes('event=14')));assert.ok(!calls.some(url=>url.includes('event=9')));
});
test('H2H structural corruption remains a hard failure',async()=>{
  await assert.rejects(probe({leagueId:'123',fetchJSON:async url=>{
    if(url.includes('bootstrap-static'))return {events:[{id:14,is_current:true}]};
    if(url.includes('/standings/'))return {standings:{results:[{},{}]}};
    return {has_next:false,results:[{event:15,entry_1_entry:1,entry_2_entry:2}]};
  }}),/different gameweek/);
});
test('H2H unavailable feed retries transient errors and distinguishes them from corruption',async()=>{
  let calls=0;const fetcher=async()=>{calls++;return {ok:false,status:503}};
  await assert.rejects(fetchFpl('https://example.invalid',{fetcher,pause:async()=>{}}),FeedUnavailable);
  assert.equal(calls,3);
  calls=0;const recover=async()=>{calls++;return calls===1?{ok:false,status:429}:{ok:true,status:200,headers:{get:()=> 'application/json'},json:async()=>({ok:1})}};
  assert.deepEqual(await fetchFpl('https://example.invalid',{fetcher:recover,pause:async()=>{}}),{ok:1});
  assert.equal(calls,2);
  await assert.rejects(fetchFpl('https://example.invalid',{fetcher:async()=>({ok:false,status:404}),pause:async()=>{}}),/Unexpected FPL HTTP 404/);
});
test('no current gameweek is explicitly inconclusive',async()=>{
  assert.equal((await probe({fetchJSON:async()=>({events:[]})})).status,'not-current');
});
