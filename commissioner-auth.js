"use strict";
const crypto = require("node:crypto");
function decodeBase32(value) {
  const input = String(value || "").trim().toUpperCase();
  if (!/^[A-Z2-7]{32,128}$/.test(input)) return null;
  let bits = 0, acc = 0;
  const bytes = [];
  for (const ch of input) {
    acc = (acc << 5) | "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(ch);
    bits += 5;
    if (bits >= 8) { bits -= 8; bytes.push((acc >>> bits) & 255); }
  }
  return bytes.length >= 20 && (bits === 0 || (acc & ((1 << bits)-1)) === 0) ? Buffer.from(bytes) : null;
}
function equalText(a,b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const x=Buffer.from(a), y=Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x,y);
}
function codeAt(key, step) {
  const counter=Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest=crypto.createHmac("sha1",key).update(counter).digest();
  const offset=digest[digest.length-1]&15;
  return String((digest.readUInt32BE(offset)&0x7fffffff)%1000000).padStart(6,"0");
}
// One previous/current/next 30-second window; already used steps are rejected.
function matchingStep(key, otp, lastStep=-1, now=Date.now()) {
  if (!key || !/^[0-9]{6}$/.test(String(otp || ""))) return null;
  const current=Math.floor(now/30000);
  for (const step of [current,current-1,current+1]) {
    if (step>=0 && step>lastStep && equalText(codeAt(key,step),String(otp))) return step;
  }
  return null;
}
// Separate admin session key; knowing the ordinary sync signing key is insufficient.
function commissionerSessionKey(totpKey, accessCode) {
  return totpKey && accessCode ? crypto.createHmac("sha256",totpKey).update("DLeague commissioner session v1\0").update(accessCode).digest() : null;
}
module.exports={decodeBase32,equalText,codeAt,matchingStep,commissionerSessionKey};
