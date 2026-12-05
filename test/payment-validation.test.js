"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path");
const source=fs.readFileSync(path.join(__dirname,"..","server.js"),"utf8");
const slice=(a,b)=>{const i=source.indexOf(a),j=source.indexOf(b,i+1);assert.ok(i>=0&&j>i);return source.slice(i,j);};
const make=(src,exports,ctx={})=>new Function(...Object.keys(ctx),src+"\nreturn {"+exports+"};")(...Object.values(ctx));
const validator=make(slice("function verifiedCheckoutAmount(","async function reconcileVerifiedPayment("),"verifiedCheckoutAmount",{COMPETITIONS:{fpl:{seasonFee:30000}}}).verifiedCheckoutAmount;
const p={reference:"BEEF-test",type:"beef_stake",amount:5000};
const valid={reference:p.reference,status:"success",currency:"NGN",amount:517767,fees:17767};
test("Paystack customer-paid fees: exact stake net, no manual approval",()=>{
 assert.equal(validator(p,valid),5000);
 assert.equal(validator(p,{...valid,amount:500000,fees:0}),5000);
 assert.equal(validator(p,{...valid,amount:500000,fees:17500}),5000);
 for(const bad of [{amount:499999},{fees:0},{fees:17766},{currency:"USD"},{status:"pending"},{reference:"different"},{fees:null},{amount:517767.5}])assert.equal(validator(p,{...valid,...bad}),null);
 assert.equal(validator({reference:"season",competition:"fpl",amount:30500},{reference:"season",status:"success",currency:"NGN",amount:3000000,fees:45000}),30000);
});
test("two confirmed fee-inclusive stakes credit original beef once each; retain wallet-funded stake",async()=>{
 const s={managers:[{id:"a"},{id:"b"},{id:"c"}],payments:[{...p,reference:"BEEF-one",managerId:"a",beefId:"beef",status:"pending"},{...p,reference:"BEEF-two",managerId:"b",beefId:"beef",status:"pending"}],beefs:[{id:"beef",stake:5000,status:"accepted",proposerId:"c",participants:["a","b","c"],paidBy:{c:{amount:5000,ref:"wallet"}},totalStaked:5000,prizePot:4500}],settings:{firstRunnerUpPot:250,secondRunnerUpPot:150,houseFplAdmin:100},ledger:[]};
 let id=0;
 const h=make(slice("async function confirmPayment(","function countPaidManagersInStore("),"confirmPayment",{loadStore:async()=>s,getManagerById:i=>s.managers.find(m=>m.id===i),nowISO:()=>new Date().toISOString(),generateId:()=>String(++id),entryDeadlinePassed:()=>false,writeAtomicCollection:()=>{},persistStore:async()=>{}});
 for(const pay of s.payments){const data={...valid,reference:pay.reference};const net=validator(pay,data);assert.equal(net,5000);await h.confirmPayment(pay.managerId,undefined,pay.reference,net,data);await h.confirmPayment(pay.managerId,undefined,pay.reference,net,data);}
 assert.equal(s.beefs[0].totalStaked,15000);assert.equal(s.beefs[0].prizePot,13500);assert.equal(Object.keys(s.beefs[0].paidBy).length,3);assert.equal(s.ledger.length,2);assert.equal(s.settings.firstRunnerUpPot,750);assert.equal(s.settings.secondRunnerUpPot,450);assert.equal(s.settings.houseFplAdmin,300);
});
