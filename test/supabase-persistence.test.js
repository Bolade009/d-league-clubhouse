'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {createPersistence, READ, WRITE} = require('../supabase-persistence');
const sample = () => ({managers:[{id:'m1',wallet:123}],payments:[{reference:'ref1'}],ledger:[{id:'l1',amount:123}],settings:{currentRound:14},predictions:[{round:15}],beefs:[{round:14}],notifications:[{id:'n1'}]});
function mock(initial = sample()) {
  let row = initial ? {revision:'1',payload:initial} : null;
  let writes = 0;
  const query = async (sql, params) => {
    if (sql === READ) return {rows:row ? [JSON.parse(JSON.stringify(row))] : []};
    assert.equal(sql, WRITE);
    writes++;
    if (!row || row.revision !== params[1]) return {rows:[]};
    row = {revision:String(BigInt(row.revision)+1n),payload:JSON.parse(params[0])};
    return {rows:[{revision:row.revision}]};
  };
  return {query, row:()=>row, writes:()=>writes};
}
const floors = {managers:1,payments:1,ledger:1};
test('full state survives fresh adapter initialization; no collection is discarded', async () => {
  const db = mock(); const a = createPersistence({query:db.query,floors});
  const s = await a.load(); s.managers[0].wallet = 124;
  await a.save(s);
  const b = createPersistence({query:db.query,floors});
  assert.deepEqual(await b.load(),s);
});
test('empty database never auto-seeds', async () => {
  const db = mock(null); const a = createPersistence({query:db.query,floors});
  await assert.rejects(a.load(),/initial import/);
  await assert.rejects(a.save(sample()));
  assert.equal(db.writes(),0);
});
test('queued commits preserve call order and capture each payload before mutation', async () => {
  const db = mock(); const a = createPersistence({query:db.query,floors});
  const s = await a.load(); s.settings.currentRound=15; const x=a.save(s);
  s.settings.currentRound=16; const y=a.save(s);
  assert.deepEqual(await Promise.all([x,y]),['2','3']);
  assert.equal(db.row().payload.settings.currentRound,16);
});
test('stale process cannot overwrite a newer revision', async () => {
  const db = mock(); const a=createPersistence({query:db.query,floors}); const b=createPersistence({query:db.query,floors});
  const x=await a.load(), y=await b.load();
  x.settings.currentRound=15; await a.save(x);
  await assert.rejects(b.save(y),/Revision conflict/);
  await assert.rejects(b.save(y),/unavailable/);
  assert.equal(db.row().payload.settings.currentRound,15);
});
test('payment or ledger baseline loss fails before database write', async () => {
  const db=mock(); const a=createPersistence({query:db.query,floors});
  const s=await a.load(); s.ledger=[];
  await assert.rejects(a.save(s),/ledger/); assert.equal(db.writes(),0);
});
test('database failure is propagated and stops subsequent writes', async () => {
  const db=mock(); let attempts=0;
  const a=createPersistence({floors,query:async (sql,args)=>{if(sql===WRITE){attempts++;throw new Error('connection lost');}return db.query(sql,args);}});
  const s=await a.load(); const p=a.save(s); const q=a.save(s);
  const results=await Promise.allSettled([p,q]);
  assert.equal(results[0].status,'rejected'); assert.equal(results[1].status,'rejected');
  assert.equal(attempts,1); assert.equal(a.status().failed,true);
});
