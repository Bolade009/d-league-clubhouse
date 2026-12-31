"use strict";
const test=require("node:test"), assert=require("node:assert/strict");
const {decodeBase32,equalText,codeAt,matchingStep,commissionerSessionKey}=require("../commissioner-auth");
const sample="GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"; // RFC 6238 public TEST vector, NOT production.
test("RFC 6238 SHA1 59-second vector truncated to six digits",()=>{
  const k=decodeBase32(sample); assert.equal(codeAt(k,1),"287082");
  assert.equal(matchingStep(k,"287082",-1,59000),1);
  assert.equal(matchingStep(k,"287082",1,59000),null);
  assert.equal(matchingStep(k,"000000",-1,59000),null);
  assert.equal(decodeBase32("bad"),null);
});
test("separate admin session key rotates with either secret",()=>{
  const k=decodeBase32(sample);
  assert.notDeepEqual(commissionerSessionKey(k,"test-a"),commissionerSessionKey(k,"test-b"));
  assert.equal(commissionerSessionKey(null,"test-a"),null);
  assert.equal(equalText("123456","123456"),true);
  assert.equal(equalText("123456","123457"),false);
});
test("Paystack OTP validation accepts numeric OTP and rejects literal slash",()=>{
  assert.match("123456",/^\d{4,8}$/); assert.doesNotMatch("\\dddd",/^\d{4,8}$/);
});

test("both deployed OTP input validators accept numeric codes",()=>{
  const fs=require("node:fs"),path=require("node:path");
  for(const file of ["server.js","public/app.js"]){
    const text=fs.readFileSync(path.join(__dirname,"..",file),"utf8");
    assert.ok(text.includes(String.raw`if(!/^\d{4,8}$/.test(otp))`));
    assert.ok(!text.includes(String.raw`if(!/^\\d{4,8}$/.test(otp))`));
  }
});
