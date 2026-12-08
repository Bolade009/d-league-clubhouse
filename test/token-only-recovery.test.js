'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const server = read('server.js');
const page = read('public/recovery.html');
const client = read('public/recovery.js');
const section = server.slice(server.indexOf('const restoreTokenDigest'), server.indexOf('app.use(express.json({ limit: REQUEST_BODY_LIMIT'));
function middleware(token) {
  let handler;
  const context = { EXPORT_TOKEN: token, crypto,
    app: { use(route, fn) { assert.equal(route, '/api/admin/restore-from-export'); handler = fn; } },
    express: { json(opts) { assert.equal(opts.limit, '12mb'); return (_req, _res, next) => next(); } } };
  vm.runInNewContext(section, context);
  return (headers = {}, ip = 'test-client') => {
    let status, next = false;
    const res = { set() { return this; }, status(n) { status = n; return this; }, json() { return this; } };
    handler({ method:'POST', headers, ip }, res, () => { next = true; });
    return {status, next};
  };
}
test('private export token works without any manager session', () => {
  const request = middleware('test-only-strong-private-token');
  assert.deepEqual(request({'x-export-token':'test-only-strong-private-token'}), {status:undefined,next:true});
  assert.deepEqual(request({authorization:'Bearer arbitrary'}), {status:403,next:false});
  assert.deepEqual(request({'x-export-token':'wrong'}), {status:403,next:false});
  assert.deepEqual(middleware('')({'x-export-token':'anything'}), {status:403,next:false});
});
test('incorrect attempts are throttled before parsing but correct token works', () => {
  const request = middleware('test-token');
  for (let i=0;i<10;i++) assert.equal(request({'x-export-token':'wrong'}).status,403);
  assert.equal(request({'x-export-token':'wrong'}).status,429);
  assert.equal(request({'x-export-token':'test-token'}).next,true);
});
test('restore handler independently validates token and snapshot; client has no login dependency', () => {
  const start = server.indexOf('app.post("/api/admin/restore-from-export"');
  const end = server.indexOf('const { data } = req.body',start);
  const auth = server.slice(start,end);
  assert.match(auth,/validRestoreToken\(req\)/);
  assert.doesNotMatch(auth,/verifyToken|SYNC_TOKEN|isAdminRequest/);
  assert.match(server.slice(end,end+700),/validateSnapshot\(data, existing\)/);
  assert.doesNotMatch(page,/id="email"|id="password"/);
  assert.doesNotMatch(client,/\/api\/auth\/login|Authorization/);
  assert.match(client,/'x-export-token': secret/);
  assert.match(client,/showModal\(/);
});
