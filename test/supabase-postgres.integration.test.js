'use strict';
// Runs against a disposable CI PostgreSQL service only. Never point at Supabase or production.
// Uses psql solely as a test transport; production must use a TLS-verified parameterized driver.
const test = require('node:test');
const assert = require('node:assert/strict');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {createPersistence,READ,WRITE} = require('../supabase-persistence');
const run = promisify(execFile);
const enabled = process.env.DLEAGUE_DISPOSABLE_PG === 'true';
const fixture = {managers:[{id:'synthetic-m1',wallet:123}],payments:[{reference:'test-payment',status:'confirmed'}],ledger:[{id:'test-ledger',amount:123}],settings:{testOnly:true,currentRound:{fpl:14,ucl:5}},predictions:[{round:15}],beefs:[{round:14}],notifications:[{id:'test-notice'}]};
async function sql(statement) {
  const {stdout} = await run('psql',['-X','-qAt','-v','ON_ERROR_STOP=1','-h','127.0.0.1','-p','5432','-U','dleague_ci','-d','dleague_ci','-c',statement],{env:{PATH:process.env.PATH,PGPASSWORD:'dleague_ci_only',PGCONNECT_TIMEOUT:'5'},timeout:10000});
  return stdout.trim();
}
const jsonExpression = value => "convert_from(decode('" + Buffer.from(value,'utf8').toString('base64') + "','base64'),'UTF8')::jsonb";
async function query(statement,params) {
  // Translate only the two constant adapter statements, never arbitrary SQL.
  // Base64 alphabet and a validated decimal revision are safe SQL literals.
  if(statement === READ) {
    const text = await sql("SELECT coalesce(json_agg(t),'[]'::json)::text FROM (SELECT revision::text,payload FROM dleague_legacy.league_state WHERE id=1) t");
    return {rows:JSON.parse(text)};
  }
  if(statement !== WRITE || !/^[1-9][0-9]*$/.test(params[1])) throw new Error('Unexpected test query');
  const text = await sql("WITH changed AS (UPDATE dleague_legacy.league_state SET payload="+jsonExpression(params[0])+", revision=revision+1,updated_at=now() WHERE id=1 AND revision="+params[1]+" RETURNING revision::text) SELECT coalesce(json_agg(changed),'[]'::json)::text FROM changed");
  return {rows:JSON.parse(text)};
}
test('disposable PostgreSQL: durable full state, conflicts, database constraint and missing row', {skip:!enabled,timeout:30000}, async()=>{
  // Refuse to use a database unless its name and user match the disposable service.
  assert.equal(await sql("SELECT current_database()||':'||current_user"),'dleague_ci:dleague_ci');
  await sql("CREATE SCHEMA dleague_legacy; CREATE TABLE dleague_legacy.league_state(id smallint PRIMARY KEY CHECK(id=1), revision bigint NOT NULL DEFAULT 1 CHECK(revision>0), payload jsonb NOT NULL CHECK(jsonb_typeof(payload)='object' AND payload ?& array['managers','payments','ledger','settings'] AND jsonb_typeof(payload->'managers')='array' AND jsonb_array_length(payload->'managers')>0 AND jsonb_typeof(payload->'payments')='array' AND jsonb_typeof(payload->'ledger')='array' AND jsonb_typeof(payload->'settings')='object'),updated_at timestamptz NOT NULL DEFAULT now());");
  const floors={managers:1,payments:1,ledger:1};
  const empty=createPersistence({query,floors});
  await assert.rejects(empty.load(),/initial import/);
  await sql("INSERT INTO dleague_legacy.league_state(id,payload) VALUES (1,"+jsonExpression(JSON.stringify(fixture))+")");
  const first=createPersistence({query,floors}), stale=createPersistence({query,floors});
  const s=await first.load(), old=await stale.load();
  assert.deepEqual(s,fixture);
  s.managers[0].wallet=321;
  s.settings.currentRound.fpl=15;
  assert.equal(await first.save(s),'2');
  await assert.rejects(stale.save(old),/Revision conflict/);
  // New adapter, new psql connections: no in-memory cache is shared.
  const restarted=createPersistence({query,floors});
  assert.deepEqual(await restarted.load(),s);
  await assert.rejects(sql("UPDATE dleague_legacy.league_state SET payload=jsonb_set(payload,'{managers}','[]') WHERE id=1"));
  assert.deepEqual((await query(READ,[])).rows[0].payload,s);
});
