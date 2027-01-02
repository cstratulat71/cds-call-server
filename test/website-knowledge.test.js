const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const path = require('path');

process.env.ADMIN_EMAIL = 'admin@example.com';
process.env.ADMIN_PASSWORD = 'admin-test-password';

const customersFile = path.join(process.cwd(), 'customers.json');
const serverModule = require('../server');

function request(port, method, url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: url,
      method,
      headers: {
        ...(payload && typeof body !== 'string' ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...(payload && typeof body === 'string' ? { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(payload) } : {}),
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

function htmlResponse(html, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get() { return null; } },
    async text() { return html; }
  };
}

function readCustomers() {
  try { return JSON.parse(fs.readFileSync(customersFile, 'utf8')); } catch { return {}; }
}

describe('website knowledge helpers', () => {
  it('normalizes websites and rejects non-http schemes', () => {
    assert.deepEqual(serverModule.normalizeWebsiteUrl('example.com'), { ok: true, url: 'https://example.com/' });
    assert.deepEqual(serverModule.normalizeWebsiteUrl('http://example.com/about'), { ok: true, url: 'http://example.com/about' });
    assert.equal(serverModule.normalizeWebsiteUrl('').url, '');
    assert.equal(serverModule.normalizeWebsiteUrl('javascript:alert(1)').ok, false);
    assert.equal(serverModule.normalizeWebsiteUrl('file:///etc/passwd').ok, false);
  });

  it('treats private and loopback addresses as blocked', () => {
    assert.equal(serverModule.isPrivateIp('127.0.0.1'), true);
    assert.equal(serverModule.isPrivateIp('10.0.0.8'), true);
    assert.equal(serverModule.isPrivateIp('192.168.1.20'), true);
    assert.equal(serverModule.isPrivateIp('169.254.169.254'), true);
    assert.equal(serverModule.isPrivateIp('::1'), true);
    assert.equal(serverModule.isPrivateIp('8.8.8.8'), false);
    assert.equal(serverModule.hostnameLooksPrivate('localhost'), true);
    assert.equal(serverModule.hostnameLooksPrivate('example.com'), false);
  });

  it('strips HTML down to readable text', () => {
    const text = serverModule.htmlToText('<html><head><style>p{}</style><script>alert(1)</script></head><body><h1>Acme Plumbing</h1><p>Open 8am&nbsp;to 5pm.</p></body></html>');
    assert.match(text, /Acme Plumbing/);
    assert.match(text, /Open 8am to 5pm/);
    assert.doesNotMatch(text, /alert/);
    assert.doesNotMatch(text, /<h1>/);
  });

  it('picks same-domain about/services/contact pages', () => {
    const html = `
      <a href="/about">About</a>
      <a href="/services">Services</a>
      <a href="https://example.com/pricing">Pricing</a>
      <a href="/contact">Contact</a>
      <a href="/faq">FAQ</a>
      <a href="/hours">Hours</a>
      <a href="https://other.com/about">Other</a>
      <a href="/blog">Blog</a>
    `;
    const pages = serverModule.pickInternalWebsitePages(html, 'https://example.com/');
    assert.equal(pages.length, 4);
    assert.ok(pages.every(url => url.startsWith('https://example.com/')));
    assert.ok(pages.some(url => url.includes('/about')));
    assert.equal(pages.includes('https://other.com/about'), false);
    assert.equal(pages.includes('https://example.com/blog'), false);
  });

  it('appends website knowledge and business email without changing the owner prompt tokens', () => {
    const prompt = 'Greet the caller. Then say SUMMARY_READY. If urgent say TRANSFER_NOW.';
    const instructions = serverModule.buildCustomerInstructions({
      prompt,
      website_summary: 'Acme Plumbing serves Dallas. Open weekdays 8-5.',
      summary_email: 'hello@acme.test'
    });
    assert.match(instructions, /Greet the caller/);
    assert.match(instructions, /SUMMARY_READY/);
    assert.match(instructions, /TRANSFER_NOW/);
    assert.match(instructions, /Business knowledge \(from the business website; use it to answer questions, and if something isn't covered, offer to take a message\): Acme Plumbing serves Dallas/);
    assert.doesNotMatch(instructions, /hello@acme.test/);
    assert.doesNotMatch(instructions, /Business email you may give callers/);
    assert.equal(prompt.includes('Business knowledge'), false);
  });
});

describe('website knowledge HTTP flow', () => {
  let port;

  before(async () => {
    await new Promise(resolve => serverModule.server.listen(0, '127.0.0.1', resolve));
    port = serverModule.server.address().port;
  });

  after(async () => {
    serverModule.setWebsiteFetchForTests(null);
    serverModule.setWebsiteLookupForTests(null);
    serverModule.setWebsiteSummarizerForTests(null);
    await new Promise(resolve => serverModule.server.close(resolve));
    try { fs.unlinkSync(customersFile); } catch {}
  });

  beforeEach(() => {
    try { fs.unlinkSync(customersFile); } catch {}
    serverModule.setWebsiteLookupForTests(async () => [{ address: '8.8.8.8', family: 4 }]);
    serverModule.setWebsiteFetchForTests(async url => {
      const href = String(url);
      if (href.includes('/about')) return htmlResponse('<html><body><h1>About Acme</h1><p>Family owned since 1998.</p></body></html>');
      if (href.includes('/services')) return htmlResponse('<html><body><h1>Services</h1><p>Drain cleaning and water heaters.</p></body></html>');
      return htmlResponse(`<html><body>
        <h1>Acme Plumbing</h1>
        <p>Dallas plumber. Call 214-555-0100.</p>
        <a href="/about">About</a>
        <a href="/services">Services</a>
        <a href="/contact">Contact</a>
      </body></html>`);
    });
    serverModule.setWebsiteSummarizerForTests(async text => {
      assert.match(text, /Acme Plumbing/);
      return 'Acme Plumbing is a Dallas plumber. Services include drain cleaning and water heaters. Phone 214-555-0100.';
    });
  });

  afterEach(() => {
    serverModule.setWebsiteFetchForTests(null);
    serverModule.setWebsiteLookupForTests(null);
    serverModule.setWebsiteSummarizerForTests(null);
  });

  it('blocks fetches to localhost before requesting the page', async () => {
    let fetched = false;
    serverModule.setWebsiteLookupForTests(null);
    serverModule.setWebsiteFetchForTests(async () => {
      fetched = true;
      return htmlResponse('<html></html>');
    });
    await assert.rejects(() => serverModule.assertPublicHttpUrl('http://127.0.0.1/'), /blocked/);
    await assert.rejects(() => serverModule.collectWebsiteText('http://localhost/'), /blocked/);
    assert.equal(fetched, false);
  });

  it('accepts website and summary_email on set-prompt and stores a summary', async () => {
    const created = await request(port, 'POST', '/set-prompt', {
      number: '+15550003111',
      prompt: 'Custom greeting. Then say SUMMARY_READY. If urgent say TRANSFER_NOW.',
      business_name: 'Acme Plumbing',
      website: 'acme.test',
      summary_email: 'Hello@Acme.Test',
      email: 'owner@acme.test',
      password: 'customer-secret'
    });
    assert.equal(created.status, 200);
    const refreshed = await serverModule.waitForWebsiteRefreshForTests('+15550003111');
    assert.equal(refreshed.ok, true);
    const stored = readCustomers()['+15550003111'];
    assert.equal(stored.website, 'https://acme.test/');
    assert.equal(stored.summary_email, 'hello@acme.test');
    assert.equal(stored.prompt, 'Custom greeting. Then say SUMMARY_READY. If urgent say TRANSFER_NOW.');
    assert.match(stored.website_summary, /Dallas plumber/);
    assert.ok(stored.website_fetched_at);
    const instructions = serverModule.buildCustomerInstructions(stored);
    assert.match(instructions, /SUMMARY_READY/);
    assert.match(instructions, /TRANSFER_NOW/);
    assert.match(instructions, /Business knowledge/);
    assert.doesNotMatch(instructions, /hello@acme.test/);
  });

  it('accepts business_email as an alias for summary_email on set-prompt', async () => {
    const created = await request(port, 'POST', '/set-prompt', {
      number: '+15550003112',
      prompt: 'Alias prompt. SUMMARY_READY TRANSFER_NOW',
      business_email: 'Alias@Acme.Test'
    });
    assert.equal(created.status, 200);
    assert.equal(readCustomers()['+15550003112'].summary_email, 'alias@acme.test');
  });

  it('saves profile fields and leaves the prompt unchanged when the website fetch fails', async () => {
    await request(port, 'POST', '/set-prompt', {
      number: '+15550003222',
      prompt: 'Keep this prompt. SUMMARY_READY TRANSFER_NOW',
      business_name: 'Fail Co',
      email: 'failco@example.com',
      password: 'customer-secret'
    });
    serverModule.setWebsiteFetchForTests(async () => {
      throw new Error('network down');
    });
    const login = await request(port, 'POST', '/login', {
      email: 'failco@example.com',
      password: 'customer-secret'
    });
    const saved = await request(
      port,
      'POST',
      '/profile',
      `business_name=${encodeURIComponent('Fail Co')}&website=${encodeURIComponent('fail.example')}&prompt=${encodeURIComponent('Keep this prompt. SUMMARY_READY TRANSFER_NOW')}`,
      { Cookie: cookieFrom(login) }
    );
    assert.equal(saved.status, 302);
    assert.equal(saved.headers.location, '/profile?website_error=1');
    const stored = readCustomers()['+15550003222'];
    assert.equal(stored.website, 'https://fail.example/');
    assert.equal(stored.prompt, 'Keep this prompt. SUMMARY_READY TRANSFER_NOW');
    assert.equal(stored.website_summary || '', '');
    const profile = await request(port, 'GET', '/profile?website_error=1', null, { Cookie: cookieFrom(login) });
    assert.match(profile.body, /could not read the website/);
    assert.match(profile.body, /name="website"/);
  });

  it('lets a customer save a business email in settings and an admin edit website fields', async () => {
    await request(port, 'POST', '/set-prompt', {
      number: '+15550003333',
      prompt: 'Admin edit prompt. SUMMARY_READY TRANSFER_NOW',
      business_name: 'Portal Co',
      email: 'portal@example.com',
      password: 'customer-secret'
    });
    const customerLogin = await request(port, 'POST', '/login', {
      email: 'portal@example.com',
      password: 'customer-secret'
    });
    const settings = await request(port, 'GET', '/settings', null, { Cookie: cookieFrom(customerLogin) });
    assert.match(settings.body, /Email for call summaries/);
    assert.match(settings.body, /placeholder="portal@example.com"/);
    assert.equal(readCustomers()['+15550003333'].summary_email || '', '');
    const savedSettings = await request(
      port,
      'POST',
      '/settings',
      `number=${encodeURIComponent('+15550003333')}&summary_mobile=&transfer_number=&summary_email=${encodeURIComponent('desk@portal.test')}`,
      { Cookie: cookieFrom(customerLogin) }
    );
    assert.equal(savedSettings.status, 302);
    assert.equal(readCustomers()['+15550003333'].summary_email, 'desk@portal.test');
    assert.equal(readCustomers()['+15550003333'].login.email, 'portal@example.com');

    const adminLogin = await request(port, 'POST', '/login', {
      email: 'admin@example.com',
      password: 'admin-test-password'
    });
    const view = await request(port, 'GET', '/view?number=' + encodeURIComponent('+15550003333'), null, { Cookie: cookieFrom(adminLogin) });
    assert.match(view.body, /Email for call summaries/);
    assert.match(view.body, /name="website"/);
    const savedProfile = await request(
      port,
      'POST',
      '/view-profile',
      `number=${encodeURIComponent('+15550003333')}&business_name=${encodeURIComponent('Portal Co')}&website=${encodeURIComponent('portal.test')}&prompt=${encodeURIComponent('Admin edit prompt. SUMMARY_READY TRANSFER_NOW')}`,
      { Cookie: cookieFrom(adminLogin) }
    );
    assert.equal(savedProfile.status, 302);
    assert.match(savedProfile.headers.location, /website_saved=1/);
    const stored = readCustomers()['+15550003333'];
    assert.equal(stored.website, 'https://portal.test/');
    assert.match(stored.website_summary, /Dallas plumber/);
    const refreshedView = await request(port, 'GET', savedProfile.headers.location, null, { Cookie: cookieFrom(adminLogin) });
    assert.match(refreshedView.body, /Refresh from website/);
  });
});
