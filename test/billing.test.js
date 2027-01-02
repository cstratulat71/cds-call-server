const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const path = require('path');

process.env.STRIPE_SECRET_KEY = 'sk_test_billing_mock_not_a_real_key';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_billing_mock';
process.env.STRIPE_PRICE_STARTER = 'price_starter_test';
process.env.STRIPE_PRICE_BUSY = 'price_busy_test';
process.env.STRIPE_PRICE_PRO = 'price_pro_test';
process.env.FORMSPREE_SIGNUP_URL = 'https://formspree.test/f/signup';
process.env.ADMIN_EMAIL = 'admin@example.com';
process.env.ADMIN_PASSWORD = 'admin-test-password';

const pendingFile = path.join(process.cwd(), 'pending-signups.json');
const customersFile = path.join(process.cwd(), 'customers.json');
const originalFetch = global.fetch;
const formspreePosts = [];
const checkoutCreates = [];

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
  if (href.startsWith('https://formspree.test/')) {
    formspreePosts.push({
      href,
      method: String(opts.method || 'GET').toUpperCase(),
      body: String(opts.body || '')
    });
    return jsonResponse(200, { ok: true });
  }
  return originalFetch(url, opts);
};

const serverModule = require('../server');

const stripeMock = {
  checkout: {
    sessions: {
      async create(params) {
        checkoutCreates.push(params);
        return {
          id: 'cs_test_mock',
          url: 'https://checkout.stripe.com/c/pay/cs_test_mock'
        };
      }
    }
  },
  billingPortal: {
    sessions: {
      async create(params) {
        return {
          id: 'bps_test_mock',
          url: 'https://billing.stripe.com/p/session/test_mock',
          customer: params.customer
        };
      }
    }
  },
  webhooks: {
    constructEvent(payload, signature, secret) {
      if (secret !== process.env.STRIPE_WEBHOOK_SECRET || signature !== 'valid-signature') {
        throw new Error('invalid signature');
      }
      const raw = Buffer.isBuffer(payload) ? payload.toString('utf8') : String(payload || '');
      return JSON.parse(raw);
    }
  }
};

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
        ...(payload && typeof body === 'string' ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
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

function formRequest(port, url, payload, headers = {}) {
  return request(port, 'POST', url, payload, {
    'Content-Type': 'application/x-www-form-urlencoded',
    ...headers
  });
}

function cookieFrom(res) {
  const raw = res.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : [raw];
  const match = String(list.find(Boolean) || '').match(/session=([^;]+)/);
  return match ? `session=${match[1]}` : '';
}

function cleanupLocalFiles() {
  for (const file of [pendingFile, customersFile]) {
    try { fs.unlinkSync(file); } catch {}
  }
}

function readPending() {
  try { return JSON.parse(fs.readFileSync(pendingFile, 'utf8')); } catch { return {}; }
}

describe('Stripe billing', () => {
  let port;

  before(async () => {
    serverModule.setStripeClientForTests(stripeMock);
    await new Promise(resolve => serverModule.server.listen(0, '127.0.0.1', resolve));
    port = serverModule.server.address().port;
  });

  after(async () => {
    serverModule.setStripeClientForTests(null);
    global.fetch = originalFetch;
    cleanupLocalFiles();
    await new Promise(resolve => serverModule.server.close(resolve));
  });

  beforeEach(() => {
    cleanupLocalFiles();
    formspreePosts.length = 0;
    checkoutCreates.length = 0;
    serverModule.resetCheckoutRateLimitForTests();
    serverModule.setStripeClientForTests(stripeMock);
    process.env.STRIPE_SECRET_KEY = 'sk_test_billing_mock_not_a_real_key';
    process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_billing_mock';
    process.env.STRIPE_PRICE_STARTER = 'price_starter_test';
    process.env.STRIPE_PRICE_BUSY = 'price_busy_test';
    process.env.STRIPE_PRICE_PRO = 'price_pro_test';
  });

  it('returns 503 from checkout when Stripe is not configured', async () => {
    delete process.env.STRIPE_SECRET_KEY;
    serverModule.setStripeClientForTests(null);
    const res = await request(port, 'POST', '/checkout', {
      plan: 'Starter',
      email: 'owner@example.com',
      business_name: 'Example Co',
      name: 'Pat Owner'
    });
    assert.equal(res.status, 503);
    assert.match(res.body, /Stripe billing is not configured/);
  });

  it('rejects checkout when required fields are missing', async () => {
    const res = await request(port, 'POST', '/checkout', {
      plan: 'Starter',
      email: 'owner@example.com'
    });
    assert.equal(res.status, 400);
    assert.match(res.body, /business_name is required/);
    assert.equal(checkoutCreates.length, 0);
  });

  it('maps plan text to the matching Stripe price and redirects form posts', async () => {
    assert.equal(serverModule.mapPlanToPriceId('STARTER'), 'price_starter_test');
    assert.equal(serverModule.mapPlanToPriceId('Busy plan'), 'price_busy_test');
    assert.equal(serverModule.mapPlanToPriceId('pro'), 'price_pro_test');

    const res = await formRequest(
      port,
      '/checkout',
      'plan=Starter&email=owner%40example.com&business_name=Example+Co&name=Pat+Owner&services=HVAC'
    );
    assert.equal(res.status, 303);
    assert.equal(res.headers.location, 'https://checkout.stripe.com/c/pay/cs_test_mock');
    assert.equal(checkoutCreates.length, 1);
    assert.equal(checkoutCreates[0].mode, 'subscription');
    assert.equal(checkoutCreates[0].line_items[0].price, 'price_starter_test');
    assert.equal(checkoutCreates[0].subscription_data.trial_period_days, 14);
    assert.equal(checkoutCreates[0].payment_method_collection, 'always');
    assert.equal(checkoutCreates[0].customer_email, 'owner@example.com');
    assert.equal(checkoutCreates[0].success_url, 'https://cdscalls.com/?signup=success');
    assert.match(checkoutCreates[0].cancel_url, /signup=cancelled/);
    const pending = Object.values(readPending());
    assert.equal(pending.length, 1);
    assert.equal(pending[0].payload.services, 'HVAC');
    assert.equal(checkoutCreates[0].client_reference_id, pending[0].id);
    assert.equal(checkoutCreates[0].metadata.pending_id, pending[0].id);
  });

  it('returns a Checkout URL for JSON requests and maps Busy and Pro prices', async () => {
    const busy = await request(port, 'POST', '/checkout', {
      plan: 'Busy',
      email: 'busy@example.com',
      business_name: 'Busy Co',
      name: 'Busy Owner'
    });
    assert.equal(busy.status, 200);
    assert.deepEqual(JSON.parse(busy.body), { url: 'https://checkout.stripe.com/c/pay/cs_test_mock' });
    assert.equal(checkoutCreates[0].line_items[0].price, 'price_busy_test');

    const pro = await request(port, 'POST', '/checkout', {
      plan: 'Pro',
      email: 'pro@example.com',
      business_name: 'Pro Co',
      name: 'Pro Owner'
    });
    assert.equal(pro.status, 200);
    assert.equal(checkoutCreates[1].line_items[0].price, 'price_pro_test');
  });

  it('rejects webhook posts with an invalid signature', async () => {
    const res = await request(port, 'POST', '/stripe-webhook', { type: 'checkout.session.completed' }, {
      'stripe-signature': 'bad-signature'
    });
    assert.equal(res.status, 400);
    assert.equal(res.body, 'invalid signature');
    assert.equal(formspreePosts.length, 0);
  });

  it('forwards a completed checkout to Formspree once even if Stripe retries', async () => {
    const checkout = await request(port, 'POST', '/checkout', {
      plan: 'Starter',
      email: 'signup@example.com',
      business_name: 'Signup Co',
      name: 'Signup Owner',
      phone: '2145550100',
      _subject: 'New signup — CDS'
    });
    assert.equal(checkout.status, 200);
    const pending = Object.values(readPending())[0];
    const event = {
      id: 'evt_test_checkout',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_test_mock',
          client_reference_id: pending.id,
          metadata: { pending_id: pending.id },
          customer: 'cus_test_123',
          subscription: 'sub_test_123',
          payment_status: 'no_payment_required'
        }
      }
    };

    const first = await request(port, 'POST', '/stripe-webhook', event, {
      'stripe-signature': 'valid-signature'
    });
    assert.equal(first.status, 200);
    assert.equal(formspreePosts.length, 1);
    const forwarded = new URLSearchParams(formspreePosts[0].body);
    assert.equal(forwarded.get('email'), 'signup@example.com');
    assert.equal(forwarded.get('business_name'), 'Signup Co');
    assert.equal(forwarded.get('name'), 'Signup Owner');
    assert.equal(forwarded.get('plan'), 'Starter');
    assert.equal(forwarded.get('_subject'), 'New signup — CDS');
    assert.equal(forwarded.get('stripe_customer_id'), 'cus_test_123');
    assert.equal(forwarded.get('stripe_subscription_id'), 'sub_test_123');

    const retry = await request(port, 'POST', '/stripe-webhook', event, {
      'stripe-signature': 'valid-signature'
    });
    assert.equal(retry.status, 200);
    assert.equal(formspreePosts.length, 1);
    const stored = readPending()[pending.id];
    assert.equal(stored.stripe_customer_id, 'cus_test_123');
    assert.equal(stored.stripe_subscription_id, 'sub_test_123');
    assert.ok(stored.forwarded_at);
  });

  it('shows Manage billing only for customers with a Stripe customer id', async () => {
    await request(port, 'POST', '/set-prompt', {
      number: '+15550002121',
      prompt: 'Hello',
      email: 'nobilling@example.com',
      password: 'customer-secret',
      business_name: 'No Billing Co'
    });
    const noBillingLogin = await request(port, 'POST', '/login', {
      email: 'nobilling@example.com',
      password: 'customer-secret'
    });
    const noBillingPortal = await request(port, 'GET', '/portal', null, { Cookie: cookieFrom(noBillingLogin) });
    assert.equal(noBillingPortal.status, 200);
    assert.doesNotMatch(noBillingPortal.body, /Manage billing/);

    await request(port, 'POST', '/set-prompt', {
      number: '+15550002222',
      prompt: 'Hello',
      email: 'billing@example.com',
      password: 'customer-secret',
      business_name: 'Billing Co'
    });
    const customers = JSON.parse(fs.readFileSync(customersFile, 'utf8'));
    customers['+15550002222'].stripe_customer_id = 'cus_portal_123';
    customers['+15550002222'].stripe_subscription_id = 'sub_portal_123';
    fs.writeFileSync(customersFile, JSON.stringify(customers, null, 2));

    const billingLogin = await request(port, 'POST', '/login', {
      email: 'billing@example.com',
      password: 'customer-secret'
    });
    const billingPortal = await request(port, 'GET', '/portal', null, { Cookie: cookieFrom(billingLogin) });
    assert.equal(billingPortal.status, 200);
    assert.match(billingPortal.body, /Manage billing/);
    assert.match(billingPortal.body, /href="\/billing-portal"/);

    const manage = await request(port, 'GET', '/billing-portal', null, { Cookie: cookieFrom(billingLogin) });
    assert.equal(manage.status, 303);
    assert.equal(manage.headers.location, 'https://billing.stripe.com/p/session/test_mock');
  });

  it('flags a matching customer when a subscription is deleted or a payment fails', async () => {
    await request(port, 'POST', '/set-prompt', {
      number: '+15550002323',
      prompt: 'Hello',
      email: 'flag@example.com',
      password: 'customer-secret',
      business_name: 'Flag Co'
    });
    const customers = JSON.parse(fs.readFileSync(customersFile, 'utf8'));
    customers['+15550002323'].stripe_customer_id = 'cus_flag_123';
    customers['+15550002323'].stripe_subscription_id = 'sub_flag_123';
    fs.writeFileSync(customersFile, JSON.stringify(customers, null, 2));

    const failed = await request(port, 'POST', '/stripe-webhook', {
      type: 'invoice.payment_failed',
      data: {
        object: {
          customer: 'cus_flag_123',
          parent: { subscription_details: { subscription: 'sub_flag_123' } }
        }
      }
    }, { 'stripe-signature': 'valid-signature' });
    assert.equal(failed.status, 200);
    assert.equal(JSON.parse(fs.readFileSync(customersFile, 'utf8'))['+15550002323'].billing_status, 'past_due');

    const deleted = await request(port, 'POST', '/stripe-webhook', {
      type: 'customer.subscription.deleted',
      data: { object: { id: 'sub_flag_123', customer: 'cus_flag_123' } }
    }, { 'stripe-signature': 'valid-signature' });
    assert.equal(deleted.status, 200);
    const stored = JSON.parse(fs.readFileSync(customersFile, 'utf8'))['+15550002323'];
    assert.equal(stored.billing_status, 'canceled');
    assert.equal(stored.prompt, 'Hello');
  });
});
