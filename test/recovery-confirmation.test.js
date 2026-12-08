'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {snapshotCounts,validateSnapshot}=require('../backup-validation');
const server=fs.readFileSync(path.join(__dirname,'../server.js'),'utf8');
const client=fs.readFileSync(path.join(__dirname,'../public/recovery.js'),'utf8');
const start=server.indexOf('app.post("/api/admin/restore-from-export"');
const end=server.indexOf('// === ADMIN SUPERPOWERS FOR SMOOTH SEASON RUN ===',start);
const route=server.slice(start,end);
function fixture(){return {managers:[{id:'m1',email:'admin@example.invalid'},{id:'m2',email:'manager@example.invalid'}],payments:[{id:'p1'}],ledger:[{id:'l1'}],settings:{},events:[],beefs:[]};}
async function run(fail){
  let handler, disk, response, status=200;
  const context={app:{post(_path,fn){handler=fn;}},validRestoreToken:()=>true,snapshotCounts,validateSnapshot,
    storeCache:{managers:[],payments:[],ledger:[],settings:{}},getStore(){return context.storeCache;},
    writeAtomicSidecar(){},writeAtomicCollection(){},setTimeout(fn){fn();},ADMIN_EMAIL:'admin@example.invalid',ADMIN_ACCESS_CODE:'test-only',
    generateId:()=> 'new-event',nowISO:()=> '2026-12-08T00:00:00Z',reconstructBeefsFromPayments(){},reconcileRunnerUpPots(){},
    persistStore:async()=>{disk=JSON.parse(JSON.stringify(context.storeCache));},readSidecarData:()=>disk,
    db:{prepare(){return {get(key){return {value:JSON.stringify(fail&&key==='ledger'?[]:disk[key])};}};}},
    console:{info(){},warn(){},error(){}}};
  vm.runInNewContext(route,context);
  const res={headersSent:false,status(n){status=n;return this;},json(body){response=body;return this;}};
  await handler({body:{data:fixture()}},res);
  return {status,response};
}
test('recovery reports success only after actual read-back matches',async()=>{
  const ok=await run(false);assert.equal(ok.status,200);assert.equal(ok.response.ok,true);assert.equal(ok.response.counts.managers,2);
  const bad=await run(true);assert.equal(bad.status,500);assert.match(bad.response.error,/could not be verified/);
});
test('recovery browser has a bounded timeout and refreshes status after uncertain result',()=>{
  assert.match(client,/AbortController/);assert.match(client,/timeout = 45000/);
  assert.match(client,/No confirmation received/);assert.match(client,/await loadStatus\(\)/);
  assert.doesNotMatch(client,/\/api\/auth\/login/);
});

 test('all JSON restore actions use the in-app dialog',()=>{
 const app=fs.readFileSync(path.join(__dirname,'../public/app.js'),'utf8');
 const page=fs.readFileSync(path.join(__dirname,'../public/index.html'),'utf8');
 assert.match(page,/<dialog id="backup-recovery-dialog"/);
 assert.match(app,/window\.openDLeagueRecovery\(\)/);
 assert.match(app,/onclick="openBackupFileRecovery\(\)"/);
 assert.match(app,/function restoreFromExportPrompt\(\) \{ openBackupFileRecovery\(\); \}/);
 assert.doesNotMatch(app,/window\.open\('\/recovery\.html'/);
 assert.match(page,/onclick="openBackupFileRecovery\(event\); return false;"/);
 });
