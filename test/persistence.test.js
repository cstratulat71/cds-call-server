const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const crypto = require('crypto');

process.env.SUPABASE_URL = 'https://supabase.test';
process.env.SUPABASE_SERVICE_ROLE = 'test-service-role-not-a-real-key';
process.env.ADMIN_EMAIL = 'admin@example.com';
process.env.ADMIN_PASSWORD = 'admin-test-password';

const originalFetch = global.fetch;
const rows = new Map();
let failWrites = false;

function jsonResponse(status, payload) {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() { return body; },
    async json() { return typeof payload === 'string' ? JSON.parse(payload || 'null') : payload; }
  };
}

global.fetch = async (url, opts = {}) => {
  const href = String(url);
  if (!href.startsWith('https://supabase.test/rest/v1/customers')) {
    return originalFetch(url, opts);
  }
  const method = String(opts.method || 'GET').toUpperCase();
  if (method === 'GET') {
    const parsed = new URL(href);
    const filter = parsed.searchParams.get('number');
    if (filter && filter.startsWith('eq.')) {
      const number = filter.slice(3);
      const data = rows.get(number);
      return jsonResponse(200, data ? [{ number, data }] : []);
    }
    return jsonResponse(200, [...rows.entries()].map(([number, data]) => ({ number, data })));
  }
  if (method === 'POST') {
    if (failWrites) return jsonResponse(500, { message: 'write failed' });
    const body = JSON.parse(opts.body || '{}');
    rows.set(body.number, body.data);
    return jsonResponse(201, '');
  }
  return jsonResponse(405, { message: 'method not allowed' });
};

const serverModule = require('../server');

function request(port, method, url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: url,
      method,
      headers: {
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers
      }
    }, res => {
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data, headers: res.headers }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function cookieFrom(res) {
  const raw = res.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : [raw];
  const match = String(list.find(Boolean) || '').match(/session=([^;]+)/);
  return match ? `session=${match[1]}` : '';
}

describe('Supabase persistence and login', () => {
  let port;

  before(async () => {
    await new Promise(resolve => serverModule.server.listen(0, '127.0.0.1', resolve));
    port = serverModule.server.address().port;
  });

  after(async () => {
    global.fetch = originalFetch;
    await new Promise(resolve => serverModule.server.close(resolve));
  });

  beforeEach(() => {
    rows.clear();
    failWrites = false;
    process.env.ADMIN_PASSWORD = 'admin-test-password';
  });

  it('creates a customer login via set-prompt and lets that customer log in', async () => {
    const created = await request(port, 'POST', '/set-prompt', {
      number: '+15550001111',
      prompt: 'Hello',
      email: 'Owner@Example.COM',
      password: 'customer-secret',
      business_name: 'Example Co'
    });
    assert.equal(created.status, 200);
    assert.equal(created.body, 'ok');

    const stored = rows.get('+15550001111');
    assert.equal(stored.login.email, 'owner@example.com');
    assert.equal(stored.login.role, 'customer');
    assert.ok(stored.login.password_hash);
    assert.notEqual(stored.login.password_hash, 'customer-secret');
    assert.deepEqual(stored.calls, []);

    const login = await request(port, 'POST', '/login', {
      email: 'owner@example.com',
      password: 'customer-secret'
    });
    assert.equal(login.status, 302);
    assert.equal(login.headers.location, '/portal');

    const portal = await request(port, 'GET', '/portal', null, { Cookie: cookieFrom(login) });
    assert.equal(portal.status, 200);
    assert.match(portal.body, /Call history/);
  });

  it('returns 500 when the Supabase write fails', async () => {
    failWrites = true;
    const res = await request(port, 'POST', '/set-prompt', {
      number: '+15550002222',
      prompt: 'Hello',
      email: 'fail@example.com',
      password: 'customer-secret'
    });
    assert.equal(res.status, 500);
    assert.equal(res.body, 'save failed');
    assert.equal(rows.has('+15550002222'), false);
  });

  it('disables admin login when ADMIN_PASSWORD is not set', async () => {
    delete process.env.ADMIN_PASSWORD;
    const res = await request(port, 'POST', '/login', {
      email: 'admin@example.com',
      password: 'admin-test-password'
    });
    assert.equal(res.status, 200);
    assert.match(res.body, /Invalid login/);
  });

  it('matches login email case-insensitively', async () => {
    const created = await request(port, 'POST', '/set-prompt', {
      number: '+15550003333',
      prompt: 'Hello',
      email: 'Case.User@Example.COM',
      password: 'customer-secret'
    });
    assert.equal(created.status, 200);

    const login = await request(port, 'POST', '/login', {
      email: 'CASE.USER@example.com',
      password: 'customer-secret'
    });
    assert.equal(login.status, 302);
    assert.equal(login.headers.location, '/portal');
  });

  it('still accepts a legacy sha256 password hash', async () => {
    rows.set('+15550004444', {
      business_name: 'Legacy Co',
      calls: [],
      login: {
        email: 'legacy@example.com',
        password_hash: crypto.createHash('sha256').update('legacy-secret').digest('hex'),
        role: 'customer'
      }
    });
    const login = await request(port, 'POST', '/login', {
      email: 'legacy@example.com',
      password: 'legacy-secret'
    });
    assert.equal(login.status, 302);
  });

  it('updates the customer password hash in Supabase', async () => {
    const created = await request(port, 'POST', '/set-prompt', {
      number: '+15550006666',
      prompt: 'Hello',
      email: 'reset@example.com',
      password: 'old-secret'
    });
    assert.equal(created.status, 200);
    const login = await request(port, 'POST', '/login', {
      email: 'reset@example.com',
      password: 'old-secret'
    });
    const cookie = cookieFrom(login);
    const changed = await new Promise((resolve, reject) => {
      const payload = 'current=old-secret&new=new-secret&confirm=new-secret';
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path: '/change-password',
        method: 'POST',
        headers: {
          Cookie: cookie,
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': Buffer.byteLength(payload)
        }
      }, res => {
        let data = '';
        res.on('data', c => { data += c; });
        res.on('end', () => resolve({ status: res.statusCode, body: data, headers: res.headers }));
      });
      req.on('error', reject);
      req.write(payload);
      req.end();
    });
    assert.equal(changed.status, 302);
    const stored = rows.get('+15550006666');
    assert.notEqual(stored.login.password_hash, 'new-secret');
    const oldLogin = await request(port, 'POST', '/login', {
      email: 'reset@example.com',
      password: 'old-secret'
    });
    assert.equal(oldLogin.status, 200);
    const newLogin = await request(port, 'POST', '/login', {
      email: 'reset@example.com',
      password: 'new-secret'
    });
    assert.equal(newLogin.status, 302);
  });

  it('preserves existing calls when set-prompt updates settings', async () => {
    rows.set('+15550005555', {
      business_name: 'Keep Calls',
      calls: [{ timeIso: '2027-01-01T00:00:00.000Z', summary: 'kept', recording: '' }],
      login: {
        email: 'keep@example.com',
        password_hash: crypto.createHash('sha256').update('keep-secret').digest('hex'),
        role: 'customer'
      }
    });
    const updated = await request(port, 'POST', '/set-prompt', {
      number: '+15550005555',
      prompt: 'Updated prompt',
      business_name: 'Keep Calls'
    });
    assert.equal(updated.status, 200);
    const stored = rows.get('+15550005555');
    assert.equal(stored.prompt, 'Updated prompt');
    assert.equal(stored.calls.length, 1);
    assert.equal(stored.calls[0].summary, 'kept');
    assert.equal(stored.login.email, 'keep@example.com');
  });
});
