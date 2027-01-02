const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const crypto = require('crypto');

process.env.SUPABASE_URL = 'https://supabase.test';
process.env.SUPABASE_SERVICE_ROLE = 'test-service-role-not-a-real-key';
process.env.ADMIN_EMAIL = 'admin@example.com';
process.env.ADMIN_PASSWORD = 'admin-test-password';
process.env.TWILIO_ACCOUNT_SID = 'ACtestaccountsid000000000000000000';
process.env.TWILIO_AUTH_TOKEN = 'twilio-test-token';

const originalFetch = global.fetch;
const rows = new Map();
let failWrites = false;
let failTwilioDelete = false;
const twilioDeletes = [];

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
  if (href.startsWith('https://api.twilio.com/')) {
    twilioDeletes.push({ href, method: String(opts.method || 'GET').toUpperCase() });
    if (failTwilioDelete) return jsonResponse(500, 'twilio delete failed');
    return jsonResponse(204, '');
  }
  if (href.startsWith('https://supabase.test/rest/v1/pending_signups')) {
    return jsonResponse(200, []);
  }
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
  if (method === 'DELETE') {
    const parsed = new URL(href);
    const filter = parsed.searchParams.get('number');
    if (filter && filter.startsWith('eq.')) rows.delete(filter.slice(3));
    return jsonResponse(204, '');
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

function formRequest(port, method, url, payload, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: url,
      method,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(payload),
        ...headers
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
    failTwilioDelete = false;
    twilioDeletes.length = 0;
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

  it('updates the existing customer when set-prompt omits the plus sign', async () => {
    rows.set('+15550007777', {
      business_name: 'Plus Co',
      prompt: 'Original prompt',
      calls: [{ timeIso: '2027-01-01T00:00:00.000Z', summary: 'kept', recording: '' }],
      login: {
        email: 'plus@example.com',
        password_hash: crypto.createHash('sha256').update('plus-secret').digest('hex'),
        role: 'customer'
      }
    });
    const updated = await request(port, 'POST', '/set-prompt', {
      number: '15550007777',
      prompt: 'Updated prompt',
      business_name: 'Plus Co'
    });
    assert.equal(updated.status, 200);
    assert.equal(rows.has('15550007777'), false);
    assert.equal(rows.has('+15550007777'), true);
    const stored = rows.get('+15550007777');
    assert.equal(stored.prompt, 'Updated prompt');
    assert.equal(stored.calls.length, 1);
    assert.equal(stored.login.email, 'plus@example.com');
  });

  it('lets an admin edit a customer profile without creating a duplicate row', async () => {
    rows.set('+19452125796', {
      business_name: 'Inter Jump',
      prompt: 'Original Inter Jump prompt',
      calls: [
        { timeIso: '2027-01-01T00:00:00.000Z', summary: 'one', recording: '/recordings/REaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', recordingSid: 'REaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
        { timeIso: '2027-01-01T01:00:00.000Z', summary: 'two', recording: '' }
      ],
      login: {
        email: 'interjump@example.com',
        password_hash: crypto.createHash('sha256').update('jump-secret').digest('hex'),
        role: 'customer'
      }
    });
    const login = await request(port, 'POST', '/login', {
      email: 'admin@example.com',
      password: 'admin-test-password'
    });
    const cookie = cookieFrom(login);
    const saved = await formRequest(
      port,
      'POST',
      '/view-profile',
      `number=${encodeURIComponent('+19452125796')}&business_name=${encodeURIComponent('Inter Jump Updated')}&prompt=${encodeURIComponent('Updated Inter Jump prompt')}`,
      { Cookie: cookie }
    );
    assert.equal(saved.status, 302);
    assert.equal([...rows.keys()].filter(key => String(key).includes('19452125796')).length, 1);
    assert.equal(rows.has('+19452125796'), true);
    const stored = rows.get('+19452125796');
    assert.equal(stored.business_name, 'Inter Jump Updated');
    assert.equal(stored.prompt, 'Updated Inter Jump prompt');
    assert.equal(stored.calls.length, 2);
    assert.equal(stored.login.email, 'interjump@example.com');
    assert.equal(stored.calls[0].recordingSid, 'REaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  });

  it('lets a customer edit their own profile without creating a duplicate row', async () => {
    const created = await request(port, 'POST', '/set-prompt', {
      number: '+15550008888',
      prompt: 'Hello',
      email: 'self@example.com',
      password: 'self-secret',
      business_name: 'Self Co'
    });
    assert.equal(created.status, 200);
    const login = await request(port, 'POST', '/login', {
      email: 'self@example.com',
      password: 'self-secret'
    });
    const saved = await formRequest(
      port,
      'POST',
      '/profile',
      `business_name=${encodeURIComponent('Self Co Updated')}&prompt=${encodeURIComponent('Updated self prompt')}`,
      { Cookie: cookieFrom(login) }
    );
    assert.equal(saved.status, 302);
    assert.equal(rows.has('+15550008888'), true);
    assert.equal(rows.has('15550008888'), false);
    const stored = rows.get('+15550008888');
    assert.equal(stored.business_name, 'Self Co Updated');
    assert.equal(stored.prompt, 'Updated self prompt');
    assert.equal(stored.login.email, 'self@example.com');
  });

  it('merges a no-plus duplicate into the original customer and keeps login and calls', async () => {
    rows.set('+19452125796', {
      business_name: 'Inter Jump',
      prompt: 'Original Inter Jump prompt',
      calls: [{ timeIso: '2027-01-01T00:00:00.000Z', summary: 'kept call', recording: '/recordings/REbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', recordingSid: 'REbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' }],
      login: {
        email: 'interjump@example.com',
        password_hash: 'scrypt$salt$hash',
        role: 'customer'
      }
    });
    rows.set(' 19452125796', {
      business_name: 'Inter Jump Edited',
      prompt: 'Edited Inter Jump prompt',
      calls: []
    });
    const login = await request(port, 'POST', '/login', {
      email: 'admin@example.com',
      password: 'admin-test-password'
    });
    const customers = await request(port, 'GET', '/customers', null, { Cookie: cookieFrom(login) });
    assert.equal(customers.status, 200);
    assert.equal(rows.has(' 19452125796'), false);
    assert.equal(rows.has('19452125796'), false);
    assert.equal(rows.has('+19452125796'), true);
    const stored = rows.get('+19452125796');
    assert.equal(stored.business_name, 'Inter Jump Edited');
    assert.equal(stored.prompt, 'Edited Inter Jump prompt');
    assert.equal(stored.calls.length, 1);
    assert.equal(stored.calls[0].summary, 'kept call');
    assert.equal(stored.login.email, 'interjump@example.com');
    assert.equal(stored.login.password_hash, 'scrypt$salt$hash');
    assert.match(customers.body, /\+19452125796/);
    assert.doesNotMatch(customers.body, />19452125796</);
  });

  it('also merges a duplicate stored without a plus or leading space', async () => {
    rows.set('+19452125796', {
      business_name: 'Inter Jump',
      prompt: 'Original Inter Jump prompt',
      calls: [{ summary: 'kept call' }],
      login: {
        email: 'interjump@example.com',
        password_hash: 'scrypt$salt$hash',
        role: 'customer'
      }
    });
    rows.set('19452125796', {
      business_name: 'Inter Jump Edited',
      prompt: 'Edited Inter Jump prompt',
      calls: []
    });
    await serverModule.normalizeStoredCustomers();
    assert.equal(rows.has('19452125796'), false);
    const stored = rows.get('+19452125796');
    assert.equal(stored.business_name, 'Inter Jump Edited');
    assert.equal(stored.calls.length, 1);
    assert.equal(stored.login.email, 'interjump@example.com');
  });

  it('normalizes summary and transfer numbers on a customer that has no duplicate', async () => {
    rows.set('+19452125796', {
      business_name: 'Inter Jump',
      prompt: 'Keep prompt',
      summary_mobile: ' 64211218957',
      transfer_number: '2143931227',
      calls: [{ summary: 'kept call' }],
      login: {
        email: 'interjump@example.com',
        password_hash: 'scrypt$salt$hash',
        role: 'customer'
      }
    });
    await serverModule.normalizeStoredCustomers();
    const stored = rows.get('+19452125796');
    assert.equal(stored.summary_mobile, '+64211218957');
    assert.equal(stored.transfer_number, '+12143931227');
    assert.equal(stored.prompt, 'Keep prompt');
    assert.equal(stored.calls.length, 1);
    assert.equal(stored.login.email, 'interjump@example.com');
    assert.equal(stored.login.password_hash, 'scrypt$salt$hash');

    await serverModule.normalizeStoredCustomers();
    const again = rows.get('+19452125796');
    assert.equal(again.summary_mobile, '+64211218957');
    assert.equal(again.transfer_number, '+12143931227');
    assert.equal(again.login.password_hash, 'scrypt$salt$hash');
  });

  it('shows normalized summary and transfer numbers on the admin customer page', async () => {
    rows.set('+19452125796', {
      business_name: 'Inter Jump',
      summary_mobile: '64211218957',
      transfer_number: '(214) 393-1227',
      calls: []
    });
    const login = await request(port, 'POST', '/login', {
      email: 'admin@example.com',
      password: 'admin-test-password'
    });
    const view = await request(port, 'GET', '/view?number=%2B19452125796', null, { Cookie: cookieFrom(login) });
    assert.equal(view.status, 200);
    assert.match(view.body, /value="\+64211218957"/);
    assert.match(view.body, /value="\+12143931227"/);
    assert.doesNotMatch(view.body, /value="64211218957"/);
  });

  it('rejects customer delete without an admin session', async () => {
    rows.set('+15550009999', { business_name: 'Delete Me', calls: [] });
    const unauthenticated = await formRequest(port, 'POST', '/delete-customer', 'number=%2B15550009999');
    assert.equal(unauthenticated.status, 302);
    assert.equal(unauthenticated.headers.location, '/login');
    assert.equal(rows.has('+15550009999'), true);

    await request(port, 'POST', '/set-prompt', {
      number: '+15550001112',
      prompt: 'Hello',
      email: 'nodelete@example.com',
      password: 'customer-secret',
      business_name: 'No Delete'
    });
    const customerLogin = await request(port, 'POST', '/login', {
      email: 'nodelete@example.com',
      password: 'customer-secret'
    });
    const forbidden = await formRequest(
      port,
      'POST',
      '/delete-customer',
      'number=%2B15550009999',
      { Cookie: cookieFrom(customerLogin) }
    );
    assert.equal(forbidden.status, 403);
    assert.equal(rows.has('+15550009999'), true);
  });

  it('lets an admin delete a customer after confirmation is posted', async () => {
    rows.set('+15550009998', {
      business_name: 'Gone Co',
      calls: [{ summary: 'bye' }],
      login: { email: 'gone@example.com', password_hash: 'x', role: 'customer' }
    });
    const login = await request(port, 'POST', '/login', {
      email: 'admin@example.com',
      password: 'admin-test-password'
    });
    const deleted = await formRequest(
      port,
      'POST',
      '/delete-customer',
      'number=%2B15550009998',
      { Cookie: cookieFrom(login) }
    );
    assert.equal(deleted.status, 302);
    assert.equal(deleted.headers.location, '/customers');
    assert.equal(rows.has('+15550009998'), false);
  });

  it('lets a customer delete their own call by stable id and keeps Play on the remaining call', async () => {
    await request(port, 'POST', '/set-prompt', {
      number: '+15550001212',
      prompt: 'Hello',
      email: 'calls@example.com',
      password: 'customer-secret',
      business_name: 'Calls Co'
    });
    rows.set('+15550001212', {
      ...rows.get('+15550001212'),
      calls: [
        {
          id: 'call-keep',
          time: 'later',
          summary: 'keep this call',
          transcript: 'full keep transcript',
          recording: '/recordings/REaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          recordingSid: 'REaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
        },
        {
          id: 'call-delete',
          time: 'earlier',
          summary: 'delete this call',
          transcript: 'full delete transcript',
          recording: '/recordings/REbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          recordingSid: 'REbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
        }
      ]
    });
    const login = await request(port, 'POST', '/login', {
      email: 'calls@example.com',
      password: 'customer-secret'
    });
    const cookie = cookieFrom(login);
    const portal = await request(port, 'GET', '/portal', null, { Cookie: cookie });
    assert.equal(portal.status, 200);
    assert.match(portal.body, /Play/);
    assert.match(portal.body, /Delete/);
    assert.match(portal.body, /btn-play/);
    assert.match(portal.body, /call-actions/);
    assert.match(portal.body, /Full transcript/);
    assert.match(portal.body, /keep this call/);
    assert.match(portal.body, /href="\/recordings\/REaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"/);
    assert.match(portal.body, /target="_blank"/);

    const deleted = await formRequest(
      port,
      'POST',
      '/delete-call',
      'call_id=call-delete&number=%2B15550001212&redirect=%2Fportal',
      { Cookie: cookie }
    );
    assert.equal(deleted.status, 302);
    assert.equal(deleted.headers.location, '/portal');
    const stored = rows.get('+15550001212');
    assert.equal(stored.calls.length, 1);
    assert.equal(stored.calls[0].id, 'call-keep');
    assert.equal(stored.calls[0].summary, 'keep this call');
    assert.equal(stored.login.email, 'calls@example.com');
    assert.equal(twilioDeletes.length, 1);
    assert.match(twilioDeletes[0].href, /REbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/);

    const after = await request(port, 'GET', '/portal', null, { Cookie: cookie });
    assert.match(after.body, /keep this call/);
    assert.match(after.body, /Play/);
    assert.doesNotMatch(after.body, /delete this call/);
  });

  it('still removes the call from history when the Twilio recording delete fails', async () => {
    failTwilioDelete = true;
    rows.set('+15550001313', {
      business_name: 'Fail Twilio',
      calls: [{
        id: 'call-twilio-fail',
        summary: 'remove me',
        recordingSid: 'REcccccccccccccccccccccccccccccccc',
        recording: '/recordings/REcccccccccccccccccccccccccccccccc'
      }],
      login: {
        email: 'twiliofail@example.com',
        password_hash: crypto.createHash('sha256').update('customer-secret').digest('hex'),
        role: 'customer'
      }
    });
    const login = await request(port, 'POST', '/login', {
      email: 'twiliofail@example.com',
      password: 'customer-secret'
    });
    const deleted = await formRequest(
      port,
      'POST',
      '/delete-call',
      'call_id=call-twilio-fail&number=%2B15550001313&redirect=%2Fportal',
      { Cookie: cookieFrom(login) }
    );
    assert.equal(deleted.status, 302);
    assert.equal(rows.get('+15550001313').calls.length, 0);
    assert.equal(twilioDeletes.length, 1);
  });

  it('rejects unauthenticated call deletes and stops a customer from deleting another customer call', async () => {
    rows.set('+15550001414', {
      business_name: 'Owner Co',
      calls: [{ id: 'owner-call', summary: 'owner call', recordingSid: 'REdddddddddddddddddddddddddddddddd' }],
      login: {
        email: 'owner-calls@example.com',
        password_hash: crypto.createHash('sha256').update('customer-secret').digest('hex'),
        role: 'customer'
      }
    });
    rows.set('+15550001515', {
      business_name: 'Other Co',
      calls: [{ id: 'other-call', summary: 'other call' }],
      login: {
        email: 'other-calls@example.com',
        password_hash: crypto.createHash('sha256').update('customer-secret').digest('hex'),
        role: 'customer'
      }
    });
    const unauthenticated = await formRequest(port, 'POST', '/delete-call', 'call_id=owner-call&number=%2B15550001414');
    assert.equal(unauthenticated.status, 302);
    assert.equal(unauthenticated.headers.location, '/login');
    assert.equal(rows.get('+15550001414').calls.length, 1);

    const login = await request(port, 'POST', '/login', {
      email: 'other-calls@example.com',
      password: 'customer-secret'
    });
    const forbidden = await formRequest(
      port,
      'POST',
      '/delete-call',
      'call_id=owner-call&number=%2B15550001414&redirect=%2Fportal',
      { Cookie: cookieFrom(login) }
    );
    assert.equal(forbidden.status, 403);
    assert.equal(rows.get('+15550001414').calls.length, 1);
    assert.equal(rows.get('+15550001414').calls[0].id, 'owner-call');
  });

  it('lets an admin delete a call from the customer view by stable id', async () => {
    rows.set('+19452125796', {
      business_name: 'Inter Jump',
      calls: [
        { id: 'jump-keep', summary: 'keep jump call', recordingSid: 'REeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', recording: '/recordings/REeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' },
        { id: 'jump-delete', summary: 'delete jump call', transcript: 'jump transcript' }
      ],
      login: {
        email: 'interjump@example.com',
        password_hash: 'scrypt$salt$hash',
        role: 'customer'
      }
    });
    const login = await request(port, 'POST', '/login', {
      email: 'admin@example.com',
      password: 'admin-test-password'
    });
    const cookie = cookieFrom(login);
    const view = await request(port, 'GET', '/view?number=%2B19452125796', null, { Cookie: cookie });
    assert.equal(view.status, 200);
    assert.match(view.body, /Play/);
    assert.match(view.body, /Delete/);
    assert.match(view.body, /btn-play/);
    assert.match(view.body, /call-actions/);
    assert.match(view.body, /keep jump call/);
    assert.match(view.body, /href="\/recordings\/REeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"/);

    const deleted = await formRequest(
      port,
      'POST',
      '/delete-call',
      'call_id=jump-delete&number=%2B19452125796&redirect=%2Fview%3Fnumber%3D%252B19452125796',
      { Cookie: cookie }
    );
    assert.equal(deleted.status, 302);
    const stored = rows.get('+19452125796');
    assert.equal(stored.calls.length, 1);
    assert.equal(stored.calls[0].id, 'jump-keep');
    assert.equal(stored.login.email, 'interjump@example.com');
  });
});
