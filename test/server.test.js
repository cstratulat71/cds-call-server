const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const serverModule = require('../server');

function request(port, method, url, body) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: url,
      method,
      headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}
    }, res => {
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('HTTP API', () => {
  let port;

  before(async () => {
    await new Promise(resolve => serverModule.server.listen(0, '127.0.0.1', resolve));
    port = serverModule.server.address().port;
  });

  after(async () => {
    await new Promise(resolve => serverModule.server.close(resolve));
  });

  it('still accepts webhook posts', async () => {
    const res = await request(port, 'POST', '/webhook', { type: 'ping' });
    assert.equal(res.status, 200);
    assert.equal(res.body, 'ok');
  });

  it('rejects /set-prompt without a number', async () => {
    const missing = await request(port, 'POST', '/set-prompt', { prompt: 'hello' });
    assert.equal(missing.status, 400);
    assert.equal(missing.body, 'missing number');
  });
});
