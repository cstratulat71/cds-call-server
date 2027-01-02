const http = require('http');
const WebSocket = require('ws');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Stripe = require('stripe');

const PORT = process.env.PORT || 3000;
const XAI_API_KEY = process.env.XAI_API_KEY;
const TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID;
const TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN;
const TWILIO_FROM_NUMBER = process.env.TWILIO_FROM_NUMBER || '+14642498042';
const DEFAULT_SUMMARY_MOBILE = process.env.YOUR_MOBILE_NUMBER || process.env.CDS_SUMMARY_MOBILE;
const TRANSFER_NUMBER = process.env.TRANSFER_NUMBER || DEFAULT_SUMMARY_MOBILE;
const XAI_SUMMARY_MODEL = process.env.XAI_SUMMARY_MODEL || 'grok-4.7';
const SMS_MAX_CHARS = 306;
const SHORT_SUMMARY_MAX_CHARS = 280;
const XAI_SUMMARY_TIMEOUT_MS = 15000;
const MISSED_CALL_SUMMARY = 'Missed/hung up - no message';

const DEFAULT_SUPABASE_URL = 'https://vinspzmssigbpjjrwxgg.supabase.co';
const DATA_FILE = path.join(process.cwd(), 'customers.json'); // local fallback only
const SESSIONS = new Map();
const ACTIVE_CALLS = new Map();
const CUSTOMER_LOCKS = new Map();
const PENDING_LOCKS = new Map();
const CHECKOUT_RATE = new Map();
const PENDING_FILE = path.join(process.cwd(), 'pending-signups.json');
const CHECKOUT_SUCCESS_URL = 'https://cdscalls.com/?signup=success';
const CHECKOUT_CANCEL_URL = 'https://cdscalls.com/?signup=cancelled#packages';
const CHECKOUT_ORIGIN = 'https://cdscalls.com';
const DEFAULT_FORMSPREE_SIGNUP_URL = 'https://formspree.io/f/xkjbylpn';
const SIGNUP_SUBJECT = 'New signup — CDS';
const CHECKOUT_BODY_LIMIT = 32 * 1024;
const WEBHOOK_BODY_LIMIT = 1024 * 1024;
const CHECKOUT_RATE_WINDOW_MS = 10 * 60 * 1000;
const CHECKOUT_RATE_MAX = 20;
const SIGNUP_FIELD_LIMITS = {
  plan: 80,
  implementation_model: 120,
  name: 120,
  business_name: 160,
  business_address: 300,
  industry: 120,
  email: 254,
  phone: 40,
  business_phone: 40,
  summary_mobile: 40,
  summary_email: 254,
  transfer_number: 40,
  website: 300,
  services: 2000,
  excluded_jobs: 2000,
  service_area: 500,
  greeting: 2000,
  ai_notes: 4000,
  _subject: 200
};
const SIGNUP_DEFAULT_FIELD_LIMIT = 2000;
let stripeClient = null;
let stripeClientOverride = null;

function supabaseUrl() {
  return process.env.SUPABASE_URL || DEFAULT_SUPABASE_URL;
}
function supabaseKey() {
  return process.env.SUPABASE_SERVICE_ROLE || '';
}
function supabaseEnabled() {
  return Boolean(supabaseKey());
}
function adminEmail() {
  return String(process.env.ADMIN_EMAIL || 'cstratulat71@gmail.com').trim().toLowerCase();
}
function adminPassword() {
  return process.env.ADMIN_PASSWORD || '';
}
function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}
function normalizePhoneNumber(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const digits = raw.replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  if (digits.length >= 8 && digits.length <= 15) return `+${digits}`;
  return '';
}
function canonicalCustomerNumber(value) {
  return normalizePhoneNumber(value) || String(value || '').trim();
}
function numbersMatch(a, b) {
  const left = canonicalCustomerNumber(a);
  const right = canonicalCustomerNumber(b);
  return Boolean(left) && left === right;
}
function normalizeStoredPhoneField(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  return normalizePhoneNumber(raw) || raw;
}
function normalizeCustomerPhoneFields(data) {
  if (!data || typeof data !== 'object') return data;
  const next = { ...data };
  if (Object.prototype.hasOwnProperty.call(next, 'summary_mobile')) {
    next.summary_mobile = next.summary_mobile ? normalizeStoredPhoneField(next.summary_mobile) : next.summary_mobile;
  }
  if (Object.prototype.hasOwnProperty.call(next, 'transfer_number')) {
    next.transfer_number = next.transfer_number ? normalizeStoredPhoneField(next.transfer_number) : next.transfer_number;
  }
  return next;
}
function customerPhoneFieldsChanged(before, after) {
  return String((before && before.summary_mobile) || '') !== String((after && after.summary_mobile) || '')
    || String((before && before.transfer_number) || '') !== String((after && after.transfer_number) || '');
}
function sbHeaders(extra = {}) {
  const key = supabaseKey();
  return { apikey: key, Authorization: `Bearer ${key}`, ...extra };
}
async function readResponseBody(res) {
  try { return await res.text(); } catch { return ''; }
}

async function sbGet(number) {
  const res = await fetch(`${supabaseUrl()}/rest/v1/customers?number=eq.${encodeURIComponent(number)}&select=number,data`, {
    headers: sbHeaders()
  });
  const body = await readResponseBody(res);
  if (!res.ok) {
    console.error('Supabase sbGet failed', res.status, body);
    throw new Error(`Supabase read failed (${res.status})`);
  }
  let rows;
  try { rows = JSON.parse(body || '[]'); } catch (err) {
    console.error('Supabase sbGet parse failed', err.message || err, body);
    throw new Error('Supabase read failed (invalid JSON)');
  }
  if (!Array.isArray(rows)) {
    console.error('Supabase sbGet unexpected payload', body);
    throw new Error('Supabase read failed (unexpected payload)');
  }
  return rows[0]?.data || null;
}
async function sbSet(number, data) {
  const res = await fetch(`${supabaseUrl()}/rest/v1/customers?on_conflict=number`, {
    method: 'POST',
    headers: sbHeaders({
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=minimal'
    }),
    body: JSON.stringify({ number, data })
  });
  const body = await readResponseBody(res);
  if (!res.ok) {
    console.error('Supabase write failed', res.status, body);
    throw new Error(`Supabase write failed (${res.status})`);
  }
}
async function sbDelete(number) {
  const res = await fetch(`${supabaseUrl()}/rest/v1/customers?number=eq.${encodeURIComponent(number)}`, {
    method: 'DELETE',
    headers: sbHeaders({ Prefer: 'return=minimal' })
  });
  const body = await readResponseBody(res);
  if (!res.ok) {
    console.error('Supabase delete failed', res.status, body);
    throw new Error(`Supabase delete failed (${res.status})`);
  }
}
async function sbAll() {
  const res = await fetch(`${supabaseUrl()}/rest/v1/customers?select=number,data`, {
    headers: sbHeaders()
  });
  const body = await readResponseBody(res);
  if (!res.ok) {
    console.error('Supabase sbAll failed', res.status, body);
    throw new Error(`Supabase read failed (${res.status})`);
  }
  let rows;
  try { rows = JSON.parse(body || '[]'); } catch (err) {
    console.error('Supabase sbAll parse failed', err.message || err, body);
    throw new Error('Supabase read failed (invalid JSON)');
  }
  if (!Array.isArray(rows)) {
    console.error('Supabase sbAll unexpected payload', body);
    throw new Error('Supabase read failed (unexpected payload)');
  }
  const out = {};
  for (const r of rows) out[r.number] = r.data || {};
  return out;
}

function loadLocalCustomers() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { return {}; }
}
function saveLocalCustomers(data) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
}
async function loadCustomersRaw() {
  if (supabaseEnabled()) return sbAll();
  return loadLocalCustomers();
}
async function loadCustomers() {
  const all = await loadCustomersRaw();
  const out = {};
  for (const [number, data] of Object.entries(all || {})) {
    out[number] = normalizeCustomerPhoneFields(data || {});
  }
  return out;
}
function findCustomerEntry(all, number) {
  const canonical = canonicalCustomerNumber(number);
  if (!canonical) return null;
  if (all && all[canonical]) return { number: canonical, data: all[canonical] };
  const raw = String(number || '');
  if (raw && all && all[raw]) return { number: raw, data: all[raw] };
  const trimmed = raw.trim();
  if (trimmed && all && all[trimmed]) return { number: trimmed, data: all[trimmed] };
  for (const [key, data] of Object.entries(all || {})) {
    if (canonicalCustomerNumber(key) === canonical) return { number: key, data: data || {} };
  }
  return null;
}
async function loadCustomer(number) {
  if (!number) return null;
  const canonical = canonicalCustomerNumber(number);
  if (!canonical) return null;
  if (supabaseEnabled()) {
    const direct = await sbGet(canonical);
    if (direct) return normalizeCustomerPhoneFields(direct);
    const raw = String(number);
    if (raw && raw !== canonical) {
      const legacy = await sbGet(raw);
      if (legacy) return normalizeCustomerPhoneFields(legacy);
    }
    const trimmed = raw.trim();
    if (trimmed && trimmed !== canonical && trimmed !== raw) {
      const legacyTrimmed = await sbGet(trimmed);
      if (legacyTrimmed) return normalizeCustomerPhoneFields(legacyTrimmed);
    }
    const match = findCustomerEntry(await sbAll(), canonical);
    return match ? normalizeCustomerPhoneFields(match.data) : null;
  }
  const match = findCustomerEntry(loadLocalCustomers(), canonical);
  return match ? normalizeCustomerPhoneFields(match.data) : null;
}
async function saveCustomer(number, data) {
  const canonical = canonicalCustomerNumber(number);
  if (!canonical) throw new Error('missing number');
  const payload = normalizeCustomerPhoneFields(data && typeof data === 'object' ? data : {});
  if (supabaseEnabled()) {
    await sbSet(canonical, payload);
    return;
  }
  const all = loadLocalCustomers();
  all[canonical] = payload;
  saveLocalCustomers(all);
}
async function deleteCustomerRecord(number) {
  if (number == null || number === '') return;
  const key = String(number);
  if (!key) return;
  if (supabaseEnabled()) {
    await sbDelete(key);
    return;
  }
  const all = loadLocalCustomers();
  if (Object.prototype.hasOwnProperty.call(all, key)) {
    delete all[key];
    saveLocalCustomers(all);
  }
}
async function deleteCustomerAliases(canonical, keepKey = canonical) {
  const all = await loadCustomersRaw();
  for (const key of Object.keys(all || {})) {
    if (key !== keepKey && canonicalCustomerNumber(key) === canonical) {
      await deleteCustomerRecord(key);
    }
  }
}
function callMergeKey(call) {
  if (!call || typeof call !== 'object') return '';
  return [call.recordingSid || '', call.callSid || '', call.timeIso || '', call.time || '', call.summary || ''].join('|');
}
function mergeCustomerCalls(primaryCalls, secondaryCalls) {
  const merged = Array.isArray(primaryCalls) ? primaryCalls.slice() : [];
  const seen = new Set(merged.map(callMergeKey).filter(Boolean));
  for (const call of Array.isArray(secondaryCalls) ? secondaryCalls : []) {
    const key = callMergeKey(call);
    if (key && seen.has(key)) continue;
    merged.push(call);
    if (key) seen.add(key);
  }
  if (merged.length > 100) merged.length = 100;
  return merged;
}
function mergeCustomerRecords(keeper, donor, { overlayDonorProfile = false } = {}) {
  const base = keeper && typeof keeper === 'object' ? { ...keeper } : {};
  const extra = donor && typeof donor === 'object' ? donor : {};
  const next = { ...extra, ...base };
  if (base.login) next.login = base.login;
  else if (extra.login) next.login = extra.login;
  if (overlayDonorProfile) {
    if (extra.business_name) next.business_name = extra.business_name;
    if (extra.prompt) next.prompt = extra.prompt;
    if (extra.summary_mobile) next.summary_mobile = extra.summary_mobile;
    if (extra.summary_email) next.summary_email = extra.summary_email;
    if (extra.transfer_number) next.transfer_number = extra.transfer_number;
  } else {
    for (const field of ['business_name', 'prompt', 'summary_mobile', 'summary_email', 'transfer_number']) {
      if (!next[field] && extra[field]) next[field] = extra[field];
    }
  }
  if (!next.prompt && extra.prompt) next.prompt = extra.prompt;
  next.calls = mergeCustomerCalls(base.calls, extra.calls);
  return normalizeCustomerPhoneFields(next);
}
function pickKeeperKey(keys, records) {
  const canonical = canonicalCustomerNumber(keys[0]);
  if (keys.includes(canonical)) return canonical;
  const withLogin = keys.find(key => records[key] && records[key].login);
  if (withLogin) return withLogin;
  return keys.slice().sort((a, b) => ((records[b] && records[b].calls) || []).length - ((records[a] && records[a].calls) || []).length)[0];
}
async function normalizeStoredCustomers() {
  const all = await loadCustomersRaw();
  const groups = new Map();
  for (const key of Object.keys(all || {})) {
    const canonical = canonicalCustomerNumber(key);
    if (!canonical) continue;
    if (!groups.has(canonical)) groups.set(canonical, []);
    groups.get(canonical).push(key);
  }
  let merged = 0;
  for (const [canonical, keys] of groups.entries()) {
    const uniqueKeys = [...new Set(keys)];
    if (uniqueKeys.length === 1 && uniqueKeys[0] === canonical) {
      const current = all[canonical] && typeof all[canonical] === 'object' ? all[canonical] : {};
      const normalized = normalizeCustomerPhoneFields(current);
      const withIds = ensureCallIds(normalized);
      if (customerPhoneFieldsChanged(current, withIds.data) || withIds.changed) {
        await saveCustomer(canonical, withIds.data);
        merged += 1;
        console.log('Normalized stored customer record for', canonical);
      }
      continue;
    }
    const keeperKey = pickKeeperKey(uniqueKeys, all);
    let next = all[keeperKey] && typeof all[keeperKey] === 'object' ? { ...all[keeperKey] } : {};
    const donors = uniqueKeys.filter(key => key !== keeperKey);
    donors.sort((a, b) => {
      const aCanonical = a === canonical ? 1 : 0;
      const bCanonical = b === canonical ? 1 : 0;
      return aCanonical - bCanonical;
    });
    for (const donorKey of donors) {
      const overlayDonorProfile = donorKey !== canonical;
      next = mergeCustomerRecords(next, all[donorKey], { overlayDonorProfile });
    }
    next = ensureCallIds(normalizeCustomerPhoneFields(next)).data;
    if (!Array.isArray(next.calls)) next.calls = [];
    await saveCustomer(canonical, next);
    for (const key of uniqueKeys) {
      if (key !== canonical) await deleteCustomerRecord(key);
    }
    merged += 1;
    console.log('Normalized customer number', uniqueKeys.join(', '), '->', canonical);
  }
  if (merged) console.log('Customer number normalization updated', merged, 'record group(s)');
  return merged;
}
async function withCustomerLock(number, fn) {
  const lockKey = canonicalCustomerNumber(number) || String(number || '');
  const previous = CUSTOMER_LOCKS.get(lockKey) || Promise.resolve();
  let release;
  const current = new Promise(resolve => { release = resolve; });
  const queued = previous.then(() => current, () => current);
  CUSTOMER_LOCKS.set(lockKey, queued);
  await previous.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (CUSTOMER_LOCKS.get(lockKey) === queued) CUSTOMER_LOCKS.delete(lockKey);
  }
}
async function updateCustomer(number, mutator) {
  const canonical = canonicalCustomerNumber(number);
  if (!canonical) throw new Error('missing number');
  return withCustomerLock(canonical, async () => {
    const all = await loadCustomersRaw();
    const matches = Object.keys(all || {}).filter(key => canonicalCustomerNumber(key) === canonical);
    let existing = {};
    if (matches.length) {
      const keeperKey = pickKeeperKey(matches, all);
      existing = all[keeperKey] && typeof all[keeperKey] === 'object' ? { ...all[keeperKey] } : {};
      for (const key of matches) {
        if (key === keeperKey) continue;
        existing = mergeCustomerRecords(existing, all[key], { overlayDonorProfile: key !== canonical });
      }
    }
    const current = {
      ...existing,
      calls: Array.isArray(existing.calls) ? existing.calls.slice() : []
    };
    const next = ensureCallIds(normalizeCustomerPhoneFields((await mutator(current)) || current)).data;
    await saveCustomer(canonical, next);
    await deleteCustomerAliases(canonical);
    return next;
  });
}

function hash(pw) { return crypto.createHash('sha256').update(String(pw || '')).digest('hex'); }
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(pw || ''), salt, 32).toString('hex');
  return `scrypt$${salt}$${derived}`;
}
function safeEqual(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}
function verifyPassword(pw, stored) {
  if (!stored || pw == null) return false;
  const value = String(stored);
  if (value.startsWith('scrypt$')) {
    const parts = value.split('$');
    if (parts.length !== 3 || !parts[1] || !parts[2]) return false;
    const derived = crypto.scryptSync(String(pw), parts[1], 32);
    let expected;
    try { expected = Buffer.from(parts[2], 'hex'); } catch { return false; }
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  }
  return safeEqual(hash(pw), value);
}
function verifyAdminPassword(pw) {
  const expected = adminPassword();
  if (!expected) return false;
  return safeEqual(String(pw || ''), expected);
}
function customerLogin(data) {
  const login = data && data.login;
  if (!login || typeof login !== 'object') return null;
  const email = normalizeEmail(login.email);
  if (!email) return null;
  return {
    email,
    password_hash: login.password_hash || login.password || '',
    role: 'customer'
  };
}
async function findCustomerByLoginEmail(email) {
  const wanted = normalizeEmail(email);
  if (!wanted) return null;
  const customers = await loadCustomers();
  for (const [number, data] of Object.entries(customers || {})) {
    const login = customerLogin(data);
    if (login && login.email === wanted) {
      return { number: canonicalCustomerNumber(number) || number, data: data || {}, login };
    }
  }
  return null;
}
async function getUserByEmail(email) {
  const wanted = normalizeEmail(email);
  if (!wanted) return null;
  if (wanted === adminEmail()) {
    if (!adminPassword()) return null;
    return { email: wanted, role: 'admin', name: 'Admin' };
  }
  const match = await findCustomerByLoginEmail(wanted);
  if (!match) return null;
  return {
    email: match.login.email,
    role: 'customer',
    number: match.number,
    name: (match.data && match.data.business_name) || match.login.email,
    password_hash: match.login.password_hash
  };
}
function logStartupWarnings() {
  if (!supabaseEnabled()) {
    console.warn('WARNING: SUPABASE_SERVICE_ROLE is missing. Falling back to local customers.json. This is for local development only; Render restarts wipe local files. Set SUPABASE_SERVICE_ROLE (and SUPABASE_URL) on Render.');
  }
  if (!adminPassword()) {
    console.warn('WARNING: ADMIN_PASSWORD is not set. Admin login is disabled.');
  }
  if (!stripeCheckoutConfigured()) {
    console.warn('WARNING: Stripe checkout is not configured. POST /checkout will return 503 until STRIPE_SECRET_KEY, STRIPE_PRICE_STARTER, STRIPE_PRICE_BUSY, and STRIPE_PRICE_PRO are set.');
  }
  if (!stripeWebhookSecret()) {
    console.warn('WARNING: STRIPE_WEBHOOK_SECRET is not set. POST /stripe-webhook will return 503.');
  }
}
function createSession(email) {
  const token = crypto.randomBytes(24).toString('hex');
  SESSIONS.set(token, { email, created: Date.now() });
  return token;
}
function getSession(token) {
  const s = SESSIONS.get(token);
  if (!s || Date.now() - s.created > 7*24*60*60*1000) { SESSIONS.delete(token); return null; }
  return s;
}

const DEFAULT_PROMPT = `You are a professional AI receptionist for CDS Call Services.
Opening: "Hi, you've reached CDS Call Services. This is an AI receptionist and this call is recorded. How can I help you today?"
Collect name, callback number and reason. Confirm. Then say SUMMARY_READY.
If urgent or asks for a person, say you'll transfer then TRANSFER_NOW.
Be warm and concise. Never quote prices. Never claim to be human.`;

const GSM_BASIC = new Set(Array.from(
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà'
));
const GSM_EXTENDED = new Set(Array.from('^{}\\[~]|€'));

function stripCallTokens(text) {
  return String(text || '').replace(/SUMMARY_READY/g, '').replace(/TRANSFER_NOW/g, '').replace(/\s+/g, ' ').trim();
}
function sanitizeGsm7(text) {
  return String(text || '')
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2013\u2014\u2015]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/\u00A0/g, ' ')
    .split('')
    .filter(ch => GSM_BASIC.has(ch) || GSM_EXTENDED.has(ch))
    .join('')
    .replace(/[ \t]+/g, ' ')
    .trim();
}
function clipSms(text, maxChars = SMS_MAX_CHARS) {
  const clean = sanitizeGsm7(text);
  let out = '';
  let used = 0;
  for (const ch of clean) {
    const add = GSM_EXTENDED.has(ch) ? 2 : 1;
    if (used + add > maxChars) break;
    out += ch;
    used += add;
  }
  return out;
}
function formatSmsBody(businessName, shortSummary, endedEarly) {
  const name = sanitizeGsm7(businessName) || 'CDS';
  const prefix = endedEarly ? `${name} call (ended early): ` : `${name} call: `;
  return clipSms(`${prefix}${shortSummary || ''}`);
}
function fallbackSummary(transcript, callerTranscript) {
  const source = stripCallTokens(callerTranscript || transcript);
  return clipSms(source, SHORT_SUMMARY_MAX_CHARS) || 'Caller left a message.';
}
function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function sendSms(to, body, from) {
  const toNumber = normalizePhoneNumber(to) || to;
  if (!toNumber || !TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN) return;
  const fromNumber = normalizePhoneNumber(from || TWILIO_FROM_NUMBER) || from || TWILIO_FROM_NUMBER;
  const auth = Buffer.from(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`).toString('base64');
  const postData = `To=${encodeURIComponent(toNumber)}&From=${encodeURIComponent(fromNumber)}&Body=${encodeURIComponent(body)}`;
  const req = https.request({
    hostname: 'api.twilio.com',
    path: `/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Messages.json`,
    method: 'POST',
    headers: { 'Authorization': `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(postData) }
  }, res => {
    let responseBody = '';
    res.on('data', c => { responseBody += c; });
    res.on('end', () => {
      console.log('SMS status:', res.statusCode, 'from', fromNumber, 'to', toNumber);
      if (res.statusCode >= 400) console.error('SMS error body:', responseBody);
    });
  });
  req.on('error', e => console.error(e));
  req.write(postData); req.end();
}

function generateShortSummary(transcript, { businessName, calledNumber, endedEarly } = {}) {
  return new Promise(resolve => {
    if (!XAI_API_KEY) {
      console.log('Short summary skipped; XAI_API_KEY missing');
      return resolve('');
    }
    const payload = JSON.stringify({
      model: XAI_SUMMARY_MODEL,
      temperature: 0.2,
      max_completion_tokens: 120,
      reasoning_effort: 'low',
      messages: [
        {
          role: 'system',
          content: 'Write a plain-text phone call summary under 280 characters. Include caller name, callback number, business, reason, and any urgency if present. No greetings, no markdown, no labels, no quotes.'
        },
        {
          role: 'user',
          content: `Business: ${businessName || 'unknown'}\nCalled number: ${calledNumber || 'unknown'}\nEnded early: ${endedEarly ? 'yes' : 'no'}\nTranscript:\n${stripCallTokens(transcript)}`
        }
      ]
    });
    const req = https.request({
      hostname: 'api.x.ai',
      path: '/v1/chat/completions',
      method: 'POST',
      headers: {
        Authorization: `Bearer ${XAI_API_KEY}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      }
    }, res => {
      let b = '';
      res.on('data', c => { b += c; });
      res.on('end', () => {
        if (res.statusCode >= 400) {
          console.error('xAI summary error', res.statusCode, b);
          return resolve('');
        }
        try {
          const json = JSON.parse(b || '{}');
          const content = json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content;
          const text = Array.isArray(content)
            ? content.map(part => (typeof part === 'string' ? part : part && part.text) || '').join(' ')
            : String(content || '');
          resolve(clipSms(stripCallTokens(text).replace(/[*_`#]+/g, ''), SHORT_SUMMARY_MAX_CHARS));
        } catch (err) {
          console.error('xAI summary parse error', err.message || err);
          resolve('');
        }
      });
    });
    req.setTimeout(XAI_SUMMARY_TIMEOUT_MS, () => {
      console.error('xAI summary timed out');
      req.destroy();
      resolve('');
    });
    req.on('error', err => {
      console.error('xAI summary request failed', err.message || err);
      resolve('');
    });
    req.write(payload);
    req.end();
  });
}

function collectCallTranscript(call, msg) {
  if (!call || !msg) return;
  const type = String(msg.type || '');
  if (msg.transcript) call.transcript += msg.transcript + ' ';
  if (type.includes('input_audio_transcription') && msg.transcript) {
    const itemId = msg.item_id || `caller-${call.callerTurns.length}`;
    call.callerByItem[itemId] = msg.transcript;
    call.callerTurns = Object.values(call.callerByItem);
    call.callerTranscript = call.callerTurns.join(' ').trim();
    call.sawCallerEvents = true;
  }
  if ((type === 'response.output_audio_transcript.done' || type === 'response.audio_transcript.done') && msg.transcript) {
    call.receptionistTranscript += msg.transcript + ' ';
  }
  const item = msg.item || {};
  if ((type === 'conversation.item.created' || type === 'conversation.item.added') && (item.role === 'user' || msg.role === 'user')) {
    call.sawCallerEvents = true;
    const parts = item.content || [];
    const text = parts.map(part => part.transcript || part.text || '').join(' ').trim();
    if (text) {
      const itemId = item.id || msg.item_id || `caller-${call.callerTurns.length}`;
      call.callerByItem[itemId] = text;
      call.callerTurns = Object.values(call.callerByItem);
      call.callerTranscript = call.callerTurns.join(' ').trim();
    }
  }
}
function callerSpeechText(call) {
  const direct = stripCallTokens(call.callerTranscript);
  if (direct) return direct;
  if (call.sawCallerEvents) return '';
  let leftover = stripCallTokens(call.transcript);
  const receptionist = stripCallTokens(call.receptionistTranscript);
  if (receptionist) leftover = leftover.split(receptionist).join(' ').replace(/\s+/g, ' ').trim();
  return leftover;
}
function transferCall(callId, transferTo) {
  const target = normalizePhoneNumber(transferTo || TRANSFER_NUMBER) || transferTo || TRANSFER_NUMBER;
  const data = JSON.stringify({ target_uri: `tel:${target}` });
  const req = https.request({
    hostname: 'api.grok.com',
    path: `/v1/realtime/calls/${callId}/refer`,
    method: 'POST',
    headers: { 'Authorization': `Bearer ${XAI_API_KEY}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }
  }, res => console.log('Transfer status:', res.statusCode));
  req.on('error', e => console.error(e));
  req.write(data); req.end();
}
function parseBody(req) {
  return new Promise(resolve => {
    let b = '';
    req.on('data', c => b += c);
    req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); } });
  });
}
function readRawBody(req) {
  return new Promise(resolve => { let b = ''; req.on('data', c => b += c); req.on('end', () => resolve(b)); });
}
function parseForm(raw) {
  const body = {};
  for (const [k, v] of new URLSearchParams(raw || '')) {
    body[k] = v;
  }
  return body;
}

function stripeSecretKey() {
  return String(process.env.STRIPE_SECRET_KEY || '').trim();
}
function stripeWebhookSecret() {
  return String(process.env.STRIPE_WEBHOOK_SECRET || '').trim();
}
function stripePriceIds() {
  return {
    starter: String(process.env.STRIPE_PRICE_STARTER || '').trim(),
    busy: String(process.env.STRIPE_PRICE_BUSY || '').trim(),
    pro: String(process.env.STRIPE_PRICE_PRO || '').trim()
  };
}
function stripeCheckoutConfigured() {
  const prices = stripePriceIds();
  return Boolean(stripeSecretKey() && prices.starter && prices.busy && prices.pro);
}
function setStripeClientForTests(client) {
  stripeClientOverride = client || null;
  stripeClient = null;
}
function getStripeClient() {
  if (stripeClientOverride) return stripeClientOverride;
  const key = stripeSecretKey();
  if (!key) return null;
  if (!stripeClient) stripeClient = new Stripe(key);
  return stripeClient;
}
function formspreeSignupUrl() {
  return String(process.env.FORMSPREE_SIGNUP_URL || DEFAULT_FORMSPREE_SIGNUP_URL).trim();
}
function randomLetters(count = 8) {
  const letters = 'abcdefghijklmnopqrstuvwxyz';
  let out = '';
  for (let i = 0; i < count; i++) out += letters[crypto.randomInt(letters.length)];
  return out;
}
function mapPlanToPriceId(plan) {
  const text = String(plan || '').trim().toLowerCase();
  if (!text) return '';
  const prices = stripePriceIds();
  if (/\bstarter\b/.test(text)) return prices.starter;
  if (/\bbusy\b/.test(text)) return prices.busy;
  if (/\bpro\b/.test(text)) return prices.pro;
  return '';
}
function clientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || (req.socket && req.socket.remoteAddress) || 'unknown';
}
function checkoutRateLimited(ip) {
  const now = Date.now();
  const recent = (CHECKOUT_RATE.get(ip) || []).filter(ts => now - ts < CHECKOUT_RATE_WINDOW_MS);
  if (recent.length >= CHECKOUT_RATE_MAX) {
    CHECKOUT_RATE.set(ip, recent);
    return true;
  }
  recent.push(now);
  CHECKOUT_RATE.set(ip, recent);
  return false;
}
function applyCheckoutCors(req, res) {
  const origin = String(req.headers.origin || '');
  if (origin === CHECKOUT_ORIGIN) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept');
  }
}
function wantsJson(req) {
  const accept = String(req.headers.accept || '');
  const type = String(req.headers['content-type'] || '');
  return type.includes('application/json') || accept.includes('application/json');
}
function readLimitedBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) {
        const err = new Error('payload too large');
        err.status = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
function stringifySignupValue(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}
function normalizeSignupPayload(input) {
  const source = input && typeof input === 'object' ? input : {};
  const payload = {};
  for (const [key, value] of Object.entries(source)) {
    if (!key || key.length > 80) {
      const err = new Error('invalid field');
      err.status = 400;
      throw err;
    }
    const text = stringifySignupValue(value).trim();
    const limit = SIGNUP_FIELD_LIMITS[key] || SIGNUP_DEFAULT_FIELD_LIMIT;
    if (text.length > limit) {
      const err = new Error(`${key} is too long`);
      err.status = 400;
      throw err;
    }
    payload[key] = text;
  }
  return payload;
}
function validateSignupPayload(payload) {
  const required = ['plan', 'email', 'business_name', 'name'];
  for (const field of required) {
    if (!String(payload[field] || '').trim()) return `${field} is required`;
  }
  const email = normalizeEmail(payload.email);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return 'email is invalid';
  if (!mapPlanToPriceId(payload.plan)) return 'plan is invalid';
  return '';
}
function loadLocalPendingSignups() {
  try { return JSON.parse(fs.readFileSync(PENDING_FILE, 'utf8')); } catch { return {}; }
}
function saveLocalPendingSignups(data) {
  fs.writeFileSync(PENDING_FILE, JSON.stringify(data, null, 2));
}
async function sbPendingRequest(pathAndQuery, opts = {}) {
  const res = await fetch(`${supabaseUrl()}/rest/v1/pending_signups${pathAndQuery}`, {
    ...opts,
    headers: sbHeaders(opts.headers || {})
  });
  const body = await readResponseBody(res);
  if (!res.ok) {
    console.error('Supabase pending_signups request failed', res.status, body);
    throw new Error(`Supabase pending signup request failed (${res.status})`);
  }
  if (!body) return [];
  try { return JSON.parse(body); } catch (err) {
    console.error('Supabase pending_signups parse failed', err.message || err, body);
    throw new Error('Supabase pending signup read failed (invalid JSON)');
  }
}
async function savePendingSignup(record) {
  const row = {
    id: record.id,
    email: normalizeEmail(record.email),
    payload: record.payload || {},
    status: record.status || 'pending',
    stripe_customer_id: record.stripe_customer_id || null,
    stripe_subscription_id: record.stripe_subscription_id || null,
    billing_status: record.billing_status || null,
    forwarded_at: record.forwarded_at || null,
    created_at: record.created_at || new Date().toISOString(),
    updated_at: new Date().toISOString()
  };
  if (supabaseEnabled()) {
    await sbPendingRequest('?on_conflict=id', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=minimal'
      },
      body: JSON.stringify(row)
    });
    return row;
  }
  const all = loadLocalPendingSignups();
  all[row.id] = row;
  saveLocalPendingSignups(all);
  return row;
}
async function loadPendingSignup(id) {
  if (!id) return null;
  if (supabaseEnabled()) {
    const rows = await sbPendingRequest(`?id=eq.${encodeURIComponent(id)}&select=*`);
    return Array.isArray(rows) ? (rows[0] || null) : null;
  }
  return loadLocalPendingSignups()[id] || null;
}
async function findPendingSignupByEmail(email) {
  const wanted = normalizeEmail(email);
  if (!wanted) return null;
  if (supabaseEnabled()) {
    const rows = await sbPendingRequest(`?email=eq.${encodeURIComponent(wanted)}&select=*&order=created_at.desc&limit=5`);
    const list = Array.isArray(rows) ? rows : [];
    return list.find(row => row && row.stripe_customer_id) || list[0] || null;
  }
  const matches = Object.values(loadLocalPendingSignups())
    .filter(row => row && normalizeEmail(row.email) === wanted)
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  return matches.find(row => row.stripe_customer_id) || matches[0] || null;
}
async function findPendingSignupByStripe({ customerId, subscriptionId }) {
  if (supabaseEnabled()) {
    if (customerId) {
      const rows = await sbPendingRequest(`?stripe_customer_id=eq.${encodeURIComponent(customerId)}&select=*&limit=1`);
      if (Array.isArray(rows) && rows[0]) return rows[0];
    }
    if (subscriptionId) {
      const rows = await sbPendingRequest(`?stripe_subscription_id=eq.${encodeURIComponent(subscriptionId)}&select=*&limit=1`);
      if (Array.isArray(rows) && rows[0]) return rows[0];
    }
    return null;
  }
  for (const row of Object.values(loadLocalPendingSignups())) {
    if (!row) continue;
    if (customerId && row.stripe_customer_id === customerId) return row;
    if (subscriptionId && row.stripe_subscription_id === subscriptionId) return row;
  }
  return null;
}
async function withPendingLock(id, fn) {
  const lockKey = String(id || '');
  const previous = PENDING_LOCKS.get(lockKey) || Promise.resolve();
  let release;
  const current = new Promise(resolve => { release = resolve; });
  const queued = previous.then(() => current, () => current);
  PENDING_LOCKS.set(lockKey, queued);
  await previous.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (PENDING_LOCKS.get(lockKey) === queued) PENDING_LOCKS.delete(lockKey);
  }
}
async function findCustomerByStripe({ customerId, subscriptionId }) {
  const customers = await loadCustomers();
  for (const [number, data] of Object.entries(customers || {})) {
    if (!data || typeof data !== 'object') continue;
    if (customerId && data.stripe_customer_id === customerId) {
      return { number: canonicalCustomerNumber(number) || number, data };
    }
    if (subscriptionId && data.stripe_subscription_id === subscriptionId) {
      return { number: canonicalCustomerNumber(number) || number, data };
    }
  }
  return null;
}
async function linkBillingToCustomerRecord(number, data, billing) {
  if (!number || !billing || !billing.stripe_customer_id) return data;
  const next = {
    ...(data && typeof data === 'object' ? data : {}),
    stripe_customer_id: billing.stripe_customer_id,
    stripe_subscription_id: billing.stripe_subscription_id || (data && data.stripe_subscription_id) || '',
    billing_status: billing.billing_status || (data && data.billing_status) || 'trialing'
  };
  if (!next.calls) next.calls = [];
  await saveCustomer(number, next);
  return next;
}
async function attachBillingToCustomer(number, data) {
  const current = data && typeof data === 'object' ? data : {};
  if (current.stripe_customer_id) return current;
  const login = customerLogin(current);
  const email = (login && login.email) || normalizeEmail(current.email || current.summary_email);
  if (!email) return current;
  const pending = await findPendingSignupByEmail(email);
  if (!pending || !pending.stripe_customer_id) return current;
  return linkBillingToCustomerRecord(number, current, pending);
}
async function flagBillingStatus({ customerId, subscriptionId, status, logLabel }) {
  console.log(logLabel, { customerId: customerId || '', subscriptionId: subscriptionId || '', status });
  const customer = await findCustomerByStripe({ customerId, subscriptionId });
  if (customer) {
    await updateCustomer(customer.number, existing => ({
      ...existing,
      billing_status: status,
      stripe_customer_id: existing.stripe_customer_id || customerId || '',
      stripe_subscription_id: existing.stripe_subscription_id || subscriptionId || '',
      calls: existing.calls || []
    }));
    return;
  }
  const pending = await findPendingSignupByStripe({ customerId, subscriptionId });
  if (pending) {
    await savePendingSignup({ ...pending, billing_status: status });
  }
}
function stripeObjectId(value) {
  if (!value) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && value.id) return String(value.id);
  return '';
}
function invoiceSubscriptionId(invoice) {
  if (!invoice || typeof invoice !== 'object') return '';
  const parent = invoice.parent && invoice.parent.subscription_details;
  return stripeObjectId(invoice.subscription)
    || stripeObjectId(parent && parent.subscription)
    || '';
}
async function forwardSignupToFormspree(pending, stripeCustomerId, stripeSubscriptionId) {
  const payload = pending && pending.payload && typeof pending.payload === 'object' ? pending.payload : {};
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(payload)) {
    if (key === '_subject') continue;
    params.set(key, stringifySignupValue(value));
  }
  params.set('_subject', SIGNUP_SUBJECT);
  params.set('stripe_customer_id', stripeCustomerId || '');
  params.set('stripe_subscription_id', stripeSubscriptionId || '');
  const res = await fetch(formspreeSignupUrl(), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json'
    },
    body: params.toString()
  });
  const body = await readResponseBody(res);
  if (!res.ok) {
    console.error('Formspree signup forward failed', res.status, body);
    throw new Error(`Formspree forward failed (${res.status})`);
  }
}
async function handleCheckoutCompleted(session) {
  const pendingId = String(
    (session && session.client_reference_id)
    || (session && session.metadata && (session.metadata.pending_id || session.metadata.pending_signup_id))
    || ''
  ).trim();
  if (!pendingId) {
    console.error('checkout.session.completed missing pending id', session && session.id);
    return;
  }
  if (session && session.payment_status === 'unpaid') {
    console.log('checkout.session.completed still unpaid; waiting for payment', session.id);
    return;
  }
  await withPendingLock(pendingId, async () => {
    const pending = await loadPendingSignup(pendingId);
    if (!pending) {
      console.error('Pending signup not found for checkout session', pendingId, session && session.id);
      throw new Error('pending signup not found');
    }
    const stripeCustomerId = stripeObjectId(session.customer) || pending.stripe_customer_id || '';
    const stripeSubscriptionId = stripeObjectId(session.subscription) || pending.stripe_subscription_id || '';
    const billingStatus = pending.billing_status || 'trialing';
    const updated = await savePendingSignup({
      ...pending,
      status: pending.forwarded_at ? pending.status : 'paid',
      stripe_customer_id: stripeCustomerId,
      stripe_subscription_id: stripeSubscriptionId,
      billing_status: billingStatus
    });
    const existingCustomer = await findCustomerByLoginEmail(updated.email);
    if (existingCustomer) {
      await linkBillingToCustomerRecord(existingCustomer.number, existingCustomer.data, updated);
    }
    if (updated.forwarded_at) {
      console.log('Signup already forwarded to Formspree', pendingId);
      return;
    }
    await forwardSignupToFormspree(updated, stripeCustomerId, stripeSubscriptionId);
    await savePendingSignup({
      ...updated,
      status: 'forwarded',
      forwarded_at: new Date().toISOString()
    });
    console.log('Forwarded paid signup to Formspree', pendingId);
  });
}
function publicBaseUrl(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || 'http';
  return `${proto}://${req.headers.host}`;
}
function billingPortalLinkHtml(user, customer) {
  if (!user || user.role !== 'customer') return '';
  if (!getStripeClient()) return '';
  if (!customer || !customer.stripe_customer_id) return '';
  return `<p><a class="btn" href="/billing-portal">Manage billing</a></p>`;
}
function resetCheckoutRateLimitForTests() {
  CHECKOUT_RATE.clear();
}

// Recordings are linked by Twilio CallSid -> called number -> the matching portal call.
// Dial/TwiML numbers POST /recording when the recording completes. Trunk numbers send no
// callback, so after SUMMARY_READY we poll Twilio Calls/Recordings and attach the same way.
const MATCH_WINDOW_MS = 15 * 60 * 1000;
const LOOKUP_WINDOW_MS = 20 * 60 * 1000;
const LOOKUP_DELAYS_MS = [60 * 1000, 3 * 60 * 1000, 10 * 60 * 1000];

function extractE164(value) {
  const match = String(value || '').match(/\+\d{8,15}/);
  if (match) return normalizePhoneNumber(match[0]) || match[0];
  return normalizePhoneNumber(value);
}
function twilioAuthHeader() {
  return 'Basic ' + Buffer.from(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`).toString('base64');
}
function twilioGetJson(apiPath) {
  return new Promise((resolve, reject) => {
    if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN) return reject(new Error('Twilio credentials missing'));
    const req = https.request({
      hostname: 'api.twilio.com',
      path: apiPath,
      method: 'GET',
      headers: { Authorization: twilioAuthHeader() }
    }, res => {
      let b = '';
      res.on('data', c => b += c);
      res.on('end', () => {
        if (res.statusCode >= 400) return reject(new Error(`Twilio GET ${apiPath} -> ${res.statusCode} ${b}`));
        try { resolve(JSON.parse(b || '{}')); } catch (err) { reject(err); }
      });
    });
    req.on('error', reject);
    req.end();
  });
}
function callEntryTimeMs(call) {
  if (!call) return 0;
  if (call.timeIso) {
    const iso = Date.parse(call.timeIso);
    if (!Number.isNaN(iso)) return iso;
  }
  const parsed = Date.parse(call.time || '');
  return Number.isNaN(parsed) ? 0 : parsed;
}
function recordingAlreadyAttached(data, recordingSid) {
  if (!recordingSid) return false;
  for (const customer of Object.values(data || {})) {
    for (const call of customer.calls || []) {
      if (call.recordingSid === recordingSid) return true;
    }
  }
  return false;
}
function findRecordingOwner(data, recordingSid) {
  for (const [number, customer] of Object.entries(data || {})) {
    if ((customer.calls || []).some(call => call.recordingSid === recordingSid)) return number;
  }
  return '';
}
function playHref(call) {
  if (call && call.recordingSid) return `/recordings/${call.recordingSid}`;
  if (call && typeof call.recording === 'string' && call.recording.startsWith('/recordings/')) return call.recording;
  return '';
}
function newCallId() {
  return crypto.randomBytes(12).toString('hex');
}
function callStableId(call) {
  if (!call || typeof call !== 'object') return '';
  if (call.id) return String(call.id);
  if (call.recordingSid) return `rec:${call.recordingSid}`;
  if (call.callSid) return `sid:${call.callSid}`;
  const basis = [call.timeIso || '', call.time || '', call.summary || '', call.transcript || ''].join('|');
  return `legacy:${crypto.createHash('sha256').update(basis).digest('hex').slice(0, 24)}`;
}
function recordingSidFromCall(call) {
  if (!call) return '';
  if (call.recordingSid) return String(call.recordingSid);
  const href = playHref(call);
  const match = href.match(/^\/recordings\/(RE[0-9a-fA-F]{32})$/);
  return match ? match[1] : '';
}
function ensureCallIds(data) {
  if (!data || typeof data !== 'object') return { data, changed: false };
  const calls = Array.isArray(data.calls) ? data.calls : [];
  let changed = false;
  const nextCalls = calls.map(call => {
    if (!call || typeof call !== 'object') return call;
    if (call.id) return call;
    changed = true;
    return { ...call, id: callStableId(call) };
  });
  return { data: { ...data, calls: nextCalls }, changed };
}
function recordingActionsHtml(call, number, redirectTo) {
  const href = playHref(call);
  const play = href ? `<a class="btn-call btn-play" href="${href}" target="_blank">Play</a>` : '<span class="call-actions-empty">—</span>';
  const callId = callStableId(call);
  if (!callId) return `<span class="call-actions">${play}</span>`;
  return `<span class="call-actions">${play}<form method="POST" action="/delete-call" onsubmit="return confirm('Delete this call and its recording? This can\\'t be undone');">
    <input type="hidden" name="call_id" value="${escapeHtml(callId)}">
    <input type="hidden" name="number" value="${escapeHtml(number || '')}">
    <input type="hidden" name="redirect" value="${escapeHtml(redirectTo || '/portal')}">
    <button class="btn-call btn-danger" type="submit">Delete</button>
  </form></span>`;
}
function safeCallDeleteRedirect(value, fallback) {
  const raw = String(value || '');
  if (raw === '/portal' || raw === '/') return '/portal';
  if (/^\/view\?number=/.test(raw)) return raw;
  return fallback || '/portal';
}
async function deleteTwilioRecording(recordingSid) {
  if (!recordingSid) return { deleted: false, reason: 'missing' };
  if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN) {
    console.log('Twilio recording delete skipped; credentials missing', recordingSid);
    return { deleted: false, reason: 'missing-credentials' };
  }
  try {
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Recordings/${encodeURIComponent(recordingSid)}.json`, {
      method: 'DELETE',
      headers: { Authorization: twilioAuthHeader() }
    });
    if (res.status === 204 || res.status === 200 || res.status === 404) {
      console.log('Twilio recording delete', recordingSid, res.status);
      return { deleted: true, status: res.status };
    }
    const body = await readResponseBody(res);
    throw new Error(`Twilio DELETE recording ${recordingSid} -> ${res.status} ${body}`);
  } catch (err) {
    console.error('Twilio recording delete failed', recordingSid, err.message || err);
    return { deleted: false, reason: 'error' };
  }
}
function attachRecordingToData(data, { number, recordingSid, callSid, callStartMs }) {
  if (!number || !recordingSid) return { attached: false, reason: 'missing-fields' };
  if (recordingAlreadyAttached(data, recordingSid)) return { attached: false, reason: 'duplicate' };
  if (!data[number]) data[number] = { calls: [] };
  if (!data[number].calls) data[number].calls = [];
  const startMs = callStartMs || Date.now();
  const calls = data[number].calls;
  let matchIndex = -1;
  for (let i = 0; i < calls.length; i++) {
    const call = calls[i];
    if (call.recordingSid || (call.recording && call.recording !== '')) continue;
    const entryMs = callEntryTimeMs(call);
    if (entryMs && Math.abs(entryMs - startMs) <= MATCH_WINDOW_MS) {
      matchIndex = i;
      break;
    }
  }
  const recordingPath = `/recordings/${recordingSid}`;
  if (matchIndex >= 0) {
    calls[matchIndex].recording = recordingPath;
    calls[matchIndex].recordingSid = recordingSid;
    calls[matchIndex].callSid = callSid || calls[matchIndex].callSid || '';
    if (!calls[matchIndex].timeIso) calls[matchIndex].timeIso = new Date(startMs).toISOString();
    if (!calls[matchIndex].id) calls[matchIndex].id = callStableId(calls[matchIndex]);
    return { attached: true, created: false, index: matchIndex };
  }
  const start = new Date(startMs);
  calls.unshift({
    id: newCallId(),
    time: start.toLocaleString(),
    timeIso: start.toISOString(),
    summary: '(no summary)',
    recording: recordingPath,
    recordingSid,
    callSid: callSid || ''
  });
  if (calls.length > 100) calls.length = 100;
  return { attached: true, created: true, index: 0 };
}
async function savePortalCall(number, summary, extra = {}) {
  number = canonicalCustomerNumber(number);
  const started = extra.timeIso ? new Date(extra.timeIso) : new Date();
  const timeIso = Number.isNaN(started.getTime()) ? new Date().toISOString() : started.toISOString();
  const time = extra.time || new Date(timeIso).toLocaleString();
  const transcript = extra.transcript != null ? stripCallTokens(extra.transcript) : '';
  await updateCustomer(number, customer => {
    if (!customer.calls) customer.calls = [];
    const latest = customer.calls[0];
    const latestMs = callEntryTimeMs(latest);
    const startMs = Date.parse(timeIso) || Date.now();
    if (latest && latest.summary === '(no summary)' && latestMs && Math.abs(startMs - latestMs) <= MATCH_WINDOW_MS) {
      latest.summary = summary;
      latest.transcript = transcript;
      latest.time = time;
      latest.timeIso = timeIso;
      if (!latest.id) latest.id = callStableId(latest);
      console.log('Filled summary onto existing recording entry for', number);
    } else {
      customer.calls.unshift({ id: newCallId(), time, timeIso, summary, transcript, recording: '' });
    }
    if (customer.calls.length > 100) customer.calls.length = 100;
    return customer;
  });
  console.log('Saved call entry for', number, 'at', timeIso);
  scheduleRecordingLookup(number);
}
async function lookupAndAttachRecordings(number) {
  number = canonicalCustomerNumber(number);
  if (!number) return;
  if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN) {
    console.log('Recording lookup skipped; Twilio credentials missing for', number);
    return;
  }
  console.log('Recording lookup starting for', number);
  const list = await twilioGetJson(`/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Calls.json?PageSize=50`);
  const cutoff = Date.now() - LOOKUP_WINDOW_MS;
  const recent = (list.calls || []).filter(call => {
    const to = call.to || '';
    if (!to.includes(number) && extractE164(to) !== number) return false;
    const startMs = Date.parse(call.start_time || call.date_created || '') || 0;
    return startMs >= cutoff;
  });
  console.log('Recording lookup found', recent.length, 'recent Twilio calls for', number);
  for (const call of recent) {
    const recs = await twilioGetJson(`/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Recordings.json?CallSid=${encodeURIComponent(call.sid)}`);
    const startMs = Date.parse(call.start_time || call.date_created || '') || Date.now();
    for (const rec of recs.recordings || []) {
      if (rec.status && rec.status !== 'completed') {
        console.log('Recording', rec.sid, 'not completed yet:', rec.status);
        continue;
      }
      const attached = await attachRecordingForNumber({
        number,
        recordingSid: rec.sid,
        callSid: call.sid,
        callStartMs: startMs
      });
      if (attached.attached) {
        console.log('Attached recording', rec.sid, 'call', call.sid, 'to', number, attached.created ? '(new entry)' : '(matched entry)');
      } else {
        console.log('Skipped recording', rec.sid, 'for', number, '-', attached.reason);
      }
    }
  }
}
function scheduleRecordingLookup(number) {
  number = canonicalCustomerNumber(number);
  for (const delay of LOOKUP_DELAYS_MS) {
    setTimeout(() => {
      lookupAndAttachRecordings(number).catch(err => console.error('Recording lookup failed for', number, err.message || err));
    }, delay);
  }
  console.log('Scheduled recording lookups for', number, 'at 60s, 3min, 10min');
}
function streamTwilioRecording(recordingSid, clientRes, redirectsLeft = 3, mediaUrl) {
  const url = mediaUrl
    ? new URL(mediaUrl)
    : new URL(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Recordings/${recordingSid}.mp3`);
  const headers = url.hostname === 'api.twilio.com' ? { Authorization: twilioAuthHeader() } : {};
  const client = url.protocol === 'http:' ? http : https;
  const req = client.request({ hostname: url.hostname, path: url.pathname + url.search, method: 'GET', headers }, twilioRes => {
    if ([301, 302, 303, 307, 308].includes(twilioRes.statusCode) && twilioRes.headers.location && redirectsLeft > 0) {
      twilioRes.resume();
      const next = new URL(twilioRes.headers.location, url).toString();
      console.log('Recording media redirect for', recordingSid, '->', next.split('?')[0]);
      return streamTwilioRecording(recordingSid, clientRes, redirectsLeft - 1, next);
    }
    if (twilioRes.statusCode !== 200) {
      console.error('Twilio recording fetch failed', recordingSid, twilioRes.statusCode);
      twilioRes.resume();
      if (!clientRes.headersSent) {
        clientRes.writeHead(twilioRes.statusCode === 404 ? 404 : 502, { 'Content-Type': 'text/plain' });
        clientRes.end('recording unavailable');
      }
      return;
    }
    clientRes.writeHead(200, {
      'Content-Type': twilioRes.headers['content-type'] || 'audio/mpeg',
      'Cache-Control': 'private, max-age=60'
    });
    twilioRes.pipe(clientRes);
  });
  req.on('error', err => {
    console.error('Recording stream error', recordingSid, err.message || err);
    if (!clientRes.headersSent) {
      clientRes.writeHead(502, { 'Content-Type': 'text/plain' });
      clientRes.end('recording unavailable');
    }
  });
  req.end();
}

async function attachRecordingForNumber({ number, recordingSid, callSid, callStartMs }) {
  number = canonicalCustomerNumber(number);
  const all = await loadCustomers();
  if (recordingAlreadyAttached(all, recordingSid)) return { attached: false, reason: 'duplicate' };
  return withCustomerLock(number, async () => {
    const latestAll = await loadCustomers();
    if (recordingAlreadyAttached(latestAll, recordingSid)) return { attached: false, reason: 'duplicate' };
    const fresh = (await loadCustomer(number)) || latestAll[number] || { calls: [] };
    latestAll[number] = {
      ...fresh,
      calls: Array.isArray(fresh.calls) ? fresh.calls.slice() : []
    };
    const result = attachRecordingToData(latestAll, { number, recordingSid, callSid, callStartMs });
    if (result.attached) {
      await saveCustomer(number, latestAll[number]);
      await deleteCustomerAliases(number);
    }
    return result;
  });
}

function layout(title, content, email, user) {
  const isAdmin = !!(email && user && user.role === 'admin'); const nav = email ? `<nav><a href="/portal">Calls</a><a href="/settings">Settings</a><a href="/profile">Profile</a>${isAdmin?'<a href="/customers">Customers</a>':''}<a href="/change-password">Password</a><a href="/logout">Log out</a></nav>` : '';
  return `<!DOCTYPE html><html><head><title>${title} — CDS</title>
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <style>
      body{margin:0;font-family:system-ui,-apple-system,sans-serif;background:#f4f6f8;color:#1a1a1a;}
      header{background:#0A1628;color:white;padding:14px 24px;display:flex;justify-content:space-between;align-items:center;}
      nav a{color:#cbd5e1;text-decoration:none;margin-left:20px;font-size:0.95rem;}
      nav a:hover{color:white;}
      .container{max-width:1100px;margin:28px auto;padding:0 20px;}
      @media (max-width: 700px) {
        header{flex-direction:column;align-items:flex-start;padding:12px 16px;}
        nav{margin-top:10px;display:flex;flex-wrap:wrap;gap:12px;}
        nav a{margin-left:0;}
        .container{padding:0 12px;margin:16px auto;}
        .card{padding:8px;}
        table{font-size:0.9rem;}
        th,td{padding:8px 4px;}
        .calls-table{table-layout:fixed;}
        .calls-table th,.calls-table td{overflow-wrap:anywhere;}
        .calls-table .recording-cell{width:112px;overflow-wrap:normal;}
        .calls-table .col-number,.calls-table .col-business{display:none;}
      }
      .card{background:white;border-radius:12px;padding:24px;margin-bottom:20px;border:1px solid #e5e7eb;overflow-x:auto;}
      h1,h2{color:#0A1628;margin-top:0;}
      table{width:100%;border-collapse:collapse;}
      th,td{text-align:left;padding:12px;border-bottom:1px solid #eee;}
      th{background:#f9fafb;font-weight:600;}
      input,textarea,select{width:100%;padding:10px;border:1px solid #d1d5db;border-radius:8px;margin:6px 0 16px;font-size:1rem;}
      button,.btn{background:#0A1628;color:white;border:none;padding:10px 18px;border-radius:8px;cursor:pointer;font-weight:600;}
      .btn-secondary{background:#6b7280;}
      .btn-danger{background:#b91c1c;padding:6px 10px;font-size:0.85rem;}
      .calls-table{width:100%;}
      .recording-cell{white-space:nowrap;width:1%;}
      .call-actions{display:inline-flex;flex-wrap:nowrap;align-items:center;gap:6px;white-space:nowrap;vertical-align:middle;}
      .call-actions form{display:inline-flex;align-items:center;margin:0;padding:0;}
      .btn-call{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;height:24px;color:white;border:none;padding:4px 8px;border-radius:8px;cursor:pointer;font-weight:600;font-size:0.75rem;line-height:1;font-family:inherit;text-decoration:none;vertical-align:middle;}
      .btn-call:hover{filter:brightness(0.92);}
      .btn-play{background:#1f3a68;}
      .status{display:inline-block;padding:4px 10px;border-radius:20px;font-size:0.8rem;background:#d1fae5;color:#065f46;}
      details{margin-top:8px;}
      details summary{cursor:pointer;color:#0A1628;font-weight:600;}
    </style></head><body>
    <header><strong>CDS Call Services</strong>${nav}</header>
    <div class="container">${content}</div></body></html>`;
}

const server = http.createServer(async (req, res) => {
  try {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const path = url.pathname;
  const cookie = req.headers.cookie || '';
  const token = (cookie.match(/session=([^;]+)/) || [])[1];
  const session = token ? getSession(token) : null;

  // reset-admin removed for security

  if (path === '/checkout' && req.method === 'OPTIONS') {
    applyCheckoutCors(req, res);
    res.writeHead(204);
    return res.end();
  }

  if (path === '/checkout' && req.method === 'POST') {
    applyCheckoutCors(req, res);
    const json = wantsJson(req);
    const sendCheckoutError = (status, message) => {
      if (json) {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: message }));
      }
      res.writeHead(status, { 'Content-Type': 'text/plain' });
      return res.end(message);
    };
    if (!stripeCheckoutConfigured() || !getStripeClient()) {
      return sendCheckoutError(503, 'Stripe billing is not configured');
    }
    if (checkoutRateLimited(clientIp(req))) {
      return sendCheckoutError(429, 'Too many signup attempts. Please try again later.');
    }
    let raw;
    try {
      raw = await readLimitedBody(req, CHECKOUT_BODY_LIMIT);
    } catch (err) {
      return sendCheckoutError(err.status || 400, err.status === 413 ? 'payload too large' : 'invalid request');
    }
    let parsed = {};
    const contentType = String(req.headers['content-type'] || '');
    try {
      if (contentType.includes('application/json')) parsed = JSON.parse(raw.toString('utf8') || '{}');
      else parsed = parseForm(raw.toString('utf8'));
    } catch {
      return sendCheckoutError(400, 'invalid request body');
    }
    let payload;
    try {
      payload = normalizeSignupPayload(parsed);
    } catch (err) {
      return sendCheckoutError(err.status || 400, err.message || 'invalid request');
    }
    const validationError = validateSignupPayload(payload);
    if (validationError) return sendCheckoutError(400, validationError);
    const priceId = mapPlanToPriceId(payload.plan);
    if (!priceId) return sendCheckoutError(503, 'Stripe billing is not configured');
    const pendingId = crypto.randomBytes(16).toString('hex');
    try {
      await savePendingSignup({
        id: pendingId,
        email: payload.email,
        payload,
        status: 'pending',
        created_at: new Date().toISOString()
      });
    } catch (err) {
      console.error('Pending signup save failed', err.message || err);
      return sendCheckoutError(500, 'Unable to store signup');
    }
    try {
      const session = await getStripeClient().checkout.sessions.create({
        mode: 'subscription',
        line_items: [{ price: priceId, quantity: 1 }],
        subscription_data: {
          trial_period_days: 14,
          metadata: { pending_id: pendingId }
        },
        payment_method_collection: 'always',
        customer_email: normalizeEmail(payload.email),
        client_reference_id: pendingId,
        metadata: { pending_id: pendingId },
        success_url: CHECKOUT_SUCCESS_URL,
        cancel_url: CHECKOUT_CANCEL_URL,
        integration_identifier: `cds_website_signup_${randomLetters(8)}`
      });
      if (!session || !session.url) {
        console.error('Stripe Checkout Session missing url', session && session.id);
        return sendCheckoutError(502, 'Unable to start checkout');
      }
      if (json) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ url: session.url }));
      }
      res.writeHead(303, { Location: session.url });
      return res.end();
    } catch (err) {
      console.error('Checkout session create failed', err.message || err);
      return sendCheckoutError(502, 'Unable to start checkout');
    }
  }

  if (path === '/stripe-webhook' && req.method === 'POST') {
    if (!stripeWebhookSecret()) {
      res.writeHead(503, { 'Content-Type': 'text/plain' });
      return res.end('Stripe webhook is not configured');
    }
    const stripe = getStripeClient() || Stripe;
    let raw;
    try {
      raw = await readLimitedBody(req, WEBHOOK_BODY_LIMIT);
    } catch (err) {
      res.writeHead(err.status || 400, { 'Content-Type': 'text/plain' });
      return res.end(err.status === 413 ? 'payload too large' : 'invalid request');
    }
    const signature = req.headers['stripe-signature'];
    let event;
    try {
      event = stripe.webhooks.constructEvent(raw, signature, stripeWebhookSecret());
    } catch (err) {
      console.error('Stripe webhook signature verification failed', err.message || err);
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      return res.end('invalid signature');
    }
    try {
      if (event.type === 'checkout.session.completed') {
        await handleCheckoutCompleted(event.data && event.data.object);
      } else if (event.type === 'customer.subscription.deleted') {
        const subscription = event.data && event.data.object || {};
        await flagBillingStatus({
          customerId: stripeObjectId(subscription.customer),
          subscriptionId: stripeObjectId(subscription.id),
          status: 'canceled',
          logLabel: 'Stripe subscription deleted'
        });
      } else if (event.type === 'invoice.payment_failed') {
        const invoice = event.data && event.data.object || {};
        await flagBillingStatus({
          customerId: stripeObjectId(invoice.customer),
          subscriptionId: invoiceSubscriptionId(invoice),
          status: 'past_due',
          logLabel: 'Stripe invoice payment failed'
        });
      }
    } catch (err) {
      console.error('Stripe webhook handling failed', event && event.type, err.message || err);
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      return res.end('webhook handling failed');
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('ok');
  }

  if (path === '/login' && req.method === 'GET') {
    res.writeHead(200, {'Content-Type':'text/html'});
    return res.end(layout('Login', `<div class="card" style="max-width:400px;margin:80px auto;"><h2>Log in</h2>
      <form method="POST" action="/login"><label>Email</label><input name="email" type="email" required>
      <label>Password</label><input name="password" type="password" required>
      <button>Log in</button></form></div>`, ''));
  }

  if (path === '/login' && req.method === 'POST') {
    let body = {};
    if ((req.headers['content-type'] || '').includes('application/json')) body = await parseBody(req);
    else {
      const raw = await new Promise(r => { let b=''; req.on('data',c=>b+=c); req.on('end',()=>r(b)); });
      raw.split('&').forEach(p => { const [k,v]=p.split('='); body[decodeURIComponent(k)]=decodeURIComponent(v||''); });
    }
    const email = normalizeEmail(body.email);
    let loggedIn = false;
    if (email && email === adminEmail()) {
      if (!adminPassword()) {
        console.warn('WARNING: ADMIN_PASSWORD is not set. Admin login is disabled.');
      } else if (verifyAdminPassword(body.password)) {
        loggedIn = true;
      }
    } else if (email) {
      const user = await getUserByEmail(email);
      if (user && user.role === 'customer' && verifyPassword(body.password, user.password_hash)) {
        loggedIn = true;
      }
    }
    if (loggedIn) {
      const t = createSession(email);
      res.writeHead(302, { Location: '/portal', 'Set-Cookie': `session=${t}; Path=/; HttpOnly; Max-Age=604800` });
      return res.end();
    }
    res.writeHead(200, {'Content-Type':'text/html'});
    return res.end(layout('Login', `<div class="card" style="max-width:400px;margin:80px auto;"><p style="color:#b91c1c;">Invalid login. <a href="/login">Try again</a></p></div>`, ''));
  }

  if (path === '/logout') {
    if (token) SESSIONS.delete(token);
    res.writeHead(302, { Location: '/login', 'Set-Cookie': 'session=; Path=/; Max-Age=0' });
    return res.end();
  }

  if (path === '/set-prompt' && req.method === 'POST') {
    const body = await parseBody(req);
    const { number, prompt, summary_mobile, summary_email, transfer_number, email, password, business_name } = body;
    if (!number) { res.writeHead(400); return res.end('missing number'); }
    const canonical = canonicalCustomerNumber(number);
    if (!canonical) { res.writeHead(400); return res.end('missing number'); }
    try {
      await updateCustomer(canonical, existing => {
        const next = {
          ...existing,
          prompt: prompt || DEFAULT_PROMPT,
          summary_mobile: canonicalCustomerNumber(summary_mobile) || summary_mobile || DEFAULT_SUMMARY_MOBILE,
          summary_email: summary_email || '',
          transfer_number: canonicalCustomerNumber(transfer_number) || transfer_number || TRANSFER_NUMBER,
          business_name: business_name || '',
          calls: existing.calls || []
        };
        if (email && password) {
          next.login = {
            email: normalizeEmail(email),
            password_hash: hashPassword(password),
            role: 'customer'
          };
        } else if (existing.login) {
          next.login = existing.login;
        }
        return next;
      });
    } catch (err) {
      console.error('set-prompt save failed', err.message || err);
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      return res.end('save failed');
    }
    res.writeHead(200); return res.end('ok');
  }

  if (path === '/webhook' && req.method === 'POST') {
    const event = await parseBody(req);
    const endedCallId = event.data && event.data.call_id;
    if (endedCallId && ACTIVE_CALLS.has(endedCallId) && /end|hangup|complete|disconnect/i.test(event.type || '')) {
      const active = ACTIVE_CALLS.get(endedCallId);
      active.completeCall({ endedEarly: true }).catch(err => console.error('Call-end webhook handling failed', err.message || err));
    }
    if (event.type === 'realtime.call.incoming') {
      const callId = event.data.call_id;
      if (ACTIVE_CALLS.has(callId)) {
        console.log('Ignoring duplicate incoming webhook for', callId);
        res.writeHead(200); return res.end('ok');
      }
      let calledNumber = event.data.to || event.data.phone_number || '';
      if (!calledNumber && event.data.sip_headers) {
        const to = event.data.sip_headers.find(h => (h.name||'').toLowerCase() === 'to');
        if (to) calledNumber = to.value || '';
      }
      const match = (calledNumber || '').match(/\+\d+/);
      const cleanNumber = canonicalCustomerNumber(match ? match[0] : calledNumber);
      const customer = (await loadCustomer(cleanNumber)) || {};
      const prompt = customer.prompt || DEFAULT_PROMPT;
      const summaryMobile = normalizePhoneNumber(customer.summary_mobile) || customer.summary_mobile || DEFAULT_SUMMARY_MOBILE;
      const transferTo = normalizePhoneNumber(customer.transfer_number) || customer.transfer_number || TRANSFER_NUMBER;
      const businessName = customer.business_name || '';
      const callStartedAt = new Date();
      const callState = {
        callId,
        transcript: '',
        callerTranscript: '',
        receptionistTranscript: '',
        callerTurns: [],
        callerByItem: {},
        sawCallerEvents: false,
        handled: false,
        transferred: false
      };
      async function completeCall({ endedEarly }) {
        if (callState.handled) return;
        callState.handled = true;
        const fullTranscript = stripCallTokens(callState.transcript);
        const callerText = callerSpeechText(callState);
        const timeIso = callStartedAt.toISOString();
        try {
          if (endedEarly && !callerText) {
            console.log('Call ended with no caller speech', callId, cleanNumber);
            await savePortalCall(cleanNumber, MISSED_CALL_SUMMARY, { transcript: fullTranscript, timeIso });
            return;
          }
          let shortSummary = '';
          try {
            shortSummary = await generateShortSummary(fullTranscript, { businessName, calledNumber: cleanNumber, endedEarly });
          } catch (err) {
            console.error('Short summary failed', err.message || err);
          }
          if (!shortSummary) shortSummary = fallbackSummary(fullTranscript, callerText);
          const portalSummary = endedEarly ? `Ended early: ${shortSummary}` : shortSummary;
          const smsBody = formatSmsBody(businessName, shortSummary, endedEarly);
          console.log('Sending short summary SMS', { callId, number: cleanNumber, endedEarly: !!endedEarly, chars: smsBody.length });
          sendSms(summaryMobile, smsBody, cleanNumber);
          await savePortalCall(cleanNumber, portalSummary, { transcript: fullTranscript, timeIso });
        } finally {
          ACTIVE_CALLS.delete(callId);
        }
      }
      ACTIVE_CALLS.set(callId, { completeCall, callState });
      const ws = new WebSocket(`wss://api.grok.com/v1/realtime?call_id=${callId}`, { headers: { Authorization: `Bearer ${XAI_API_KEY}` } });
      ws.on('open', () => {
        ws.send(JSON.stringify({
          type: 'session.update',
          session: {
            voice: 'eve',
            instructions: prompt,
            turn_detection: { type: 'server_vad' },
            audio: { input: { transcription: { model: 'grok-transcribe' } } }
          }
        }));
        ws.send(JSON.stringify({ type: 'response.create' }));
      });
      ws.on('message', dataMsg => {
        const msg = JSON.parse(dataMsg);
        collectCallTranscript(callState, msg);
        if (!callState.handled && callState.transcript.includes('SUMMARY_READY')) {
          completeCall({ endedEarly: false }).catch(err => console.error('Summary handling failed', err.message || err));
        }
        if (!callState.transferred && callState.transcript.includes('TRANSFER_NOW')) {
          callState.transferred = true;
          transferCall(callId, transferTo);
        }
      });
      ws.on('close', () => {
        completeCall({ endedEarly: true }).catch(err => console.error('Call-end handling failed', err.message || err));
      });
      ws.on('error', err => console.error(err));
    }
    res.writeHead(200); return res.end('ok');
  }

  if (path === '/recording' && req.method === 'POST') {
    try {
      const body = parseForm(await readRawBody(req));
      const status = body.RecordingStatus || '';
      console.log('Recording callback', {
        recordingSid: body.RecordingSid || '',
        callSid: body.CallSid || '',
        status: status || '(missing)',
        source: body.RecordingSource || ''
      });
      if (status && status !== 'completed') {
        console.log('Ignoring recording callback with status', status);
      } else if (!body.RecordingSid || !body.CallSid) {
        console.log('Recording callback missing RecordingSid or CallSid');
      } else {
        const call = await twilioGetJson(`/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Calls/${encodeURIComponent(body.CallSid)}.json`);
        const number = canonicalCustomerNumber(extractE164(call.to) || call.to);
        const callStartMs = Date.parse(call.start_time || call.date_created || '') || Date.now();
        console.log('Recording callback resolved CallSid', body.CallSid, 'to', call.to, '->', number, 'start', call.start_time || call.date_created);
        if (!number) {
          console.log('Could not extract E.164 number from Twilio call', body.CallSid, call.to);
        } else {
          const result = await attachRecordingForNumber({
            number,
            recordingSid: body.RecordingSid,
            callSid: body.CallSid,
            callStartMs
          });
          if (result.attached) {
            console.log('Attached recording', body.RecordingSid, 'to', number, result.created ? '(new entry)' : '(matched entry)');
          } else {
            console.log('Skipped recording', body.RecordingSid, 'for', number, '-', result.reason);
          }
        }
      }
    } catch (err) {
      console.error('Recording callback error', err.message || err);
    }
    res.writeHead(200); return res.end('ok');
  }

  if (!session) { res.writeHead(302, {Location:'/login'}); return res.end(); }

  const user = (await getUserByEmail(session.email)) || {};
  const data = await loadCustomers();

  const recordingMatch = path.match(/^\/recordings\/([^/]+)$/);
  if (recordingMatch && req.method === 'GET') {
    const recordingSid = recordingMatch[1];
    if (!/^RE[0-9a-fA-F]{32}$/.test(recordingSid)) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      return res.end('bad recording');
    }
    const ownerNumber = canonicalCustomerNumber(findRecordingOwner(data, recordingSid)) || findRecordingOwner(data, recordingSid);
    if (!ownerNumber) {
      console.log('Recording playback miss', recordingSid, 'for', session.email);
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('not found');
    }
    if (user.role !== 'admin' && !numbersMatch(user.number, ownerNumber)) {
      console.log('Recording playback denied', recordingSid, 'for', session.email);
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end('forbidden');
    }
    console.log('Streaming recording', recordingSid, 'for', ownerNumber, 'to', session.email);
    streamTwilioRecording(recordingSid, res);
    return;
  }

  if (path === '/portal' || path === '/') {
    let calls = [];
    let customerRecord = {};
    if (user.role === 'admin') {
      calls = Object.entries(data).flatMap(([num, c]) => (c.calls||[]).map(call => ({...call, number:num, business: c.business_name||num})));
    } else if (user.number) {
      const match = findCustomerEntry(data, user.number);
      customerRecord = (match && match.data) || {};
      try {
        customerRecord = await attachBillingToCustomer(canonicalCustomerNumber(user.number) || user.number, customerRecord) || customerRecord;
      } catch (err) {
        console.error('Billing attach failed', err.message || err);
      }
      calls = (customerRecord.calls||[]).map(call => ({...call, number: canonicalCustomerNumber(user.number) || user.number, business: customerRecord.business_name||''}));
    }
    calls = calls.slice(0, 50);
    const rows = calls.map(c => {
      const transcript = c.transcript ? `<details><summary>Full transcript</summary><div style="white-space:pre-wrap;margin-top:8px;">${escapeHtml(c.transcript)}</div></details>` : '';
      return `<tr><td>${escapeHtml(c.time||'')}</td><td class="col-number">${escapeHtml(c.number||'')}</td><td class="col-business">${escapeHtml(c.business||'')}</td><td style="white-space:pre-wrap;">${escapeHtml(c.summary||'—')}${transcript}</td><td class="recording-cell">${recordingActionsHtml(c, c.number, '/portal')}</td></tr>`;
    }).join('');
    const content = `${billingPortalLinkHtml(user, customerRecord)}<h1>Call history</h1><div class="card"><table class="calls-table"><thead><tr><th>Time</th><th class="col-number">Number</th><th class="col-business">Business</th><th>Summary</th><th>Recording</th></tr></thead><tbody>${rows||'<tr><td colspan="5">No calls yet</td></tr>'}</tbody></table></div>`;
    res.writeHead(200, {'Content-Type':'text/html'});
    return res.end(layout('Calls', content, session.email, user));
  }

  if (path === '/billing-portal' && req.method === 'GET') {
    if (user.role !== 'customer' || !user.number) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end('Forbidden');
    }
    if (!stripeSecretKey() || !getStripeClient()) {
      res.writeHead(503, { 'Content-Type': 'text/plain' });
      return res.end('Stripe billing is not configured');
    }
    let customer = (await loadCustomer(user.number)) || {};
    try {
      customer = await attachBillingToCustomer(canonicalCustomerNumber(user.number) || user.number, customer) || customer;
    } catch (err) {
      console.error('Billing attach failed', err.message || err);
    }
    if (!customer.stripe_customer_id) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('billing unavailable');
    }
    try {
      const portalSession = await getStripeClient().billingPortal.sessions.create({
        customer: customer.stripe_customer_id,
        return_url: `${publicBaseUrl(req)}/portal`
      });
      if (!portalSession || !portalSession.url) {
        res.writeHead(502, { 'Content-Type': 'text/plain' });
        return res.end('Unable to start billing portal');
      }
      res.writeHead(303, { Location: portalSession.url });
      return res.end();
    } catch (err) {
      console.error('Billing portal session create failed', err.message || err);
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      return res.end('Unable to start billing portal');
    }
  }

  if (path === '/settings' && req.method === 'GET') {
    const num = canonicalCustomerNumber(user.role === 'admin' ? '+14642498042' : (user.number || Object.keys(data)[0] || ''));
    const c = (findCustomerEntry(data, num) || {}).data || {};
    const content = `<h1>Settings</h1><div class="card"><form method="POST" action="/settings">
      <label>Phone number</label><input name="number" value="${escapeHtml(num)}" ${user.role!=='admin'?'readonly':''}>
      <label>Summary SMS mobile</label><input name="summary_mobile" value="${c.summary_mobile||''}">
      <label>Transfer number</label><input name="transfer_number" value="${c.transfer_number||''}">
      <button>Save settings</button></form></div>`;
    res.writeHead(200, {'Content-Type':'text/html'});
    return res.end(layout('Settings', content, session.email, user));
  }

  if (path === '/settings' && req.method === 'POST') {
    let body = {};
    const raw = await new Promise(r => { let b=''; req.on('data',c=>b+=c); req.on('end',()=>r(b)); });
    raw.split('&').forEach(p => { const [k,v]=p.split('='); body[decodeURIComponent(k)]=decodeURIComponent(v||''); });
    const num = canonicalCustomerNumber(body.number);
    if (num) {
      if (user.role !== 'admin' && !numbersMatch(user.number, num)) {
        res.writeHead(403); return res.end('Forbidden');
      }
      await updateCustomer(num, customer => {
        customer.summary_mobile = canonicalCustomerNumber(body.summary_mobile) || body.summary_mobile || '';
        customer.transfer_number = canonicalCustomerNumber(body.transfer_number) || body.transfer_number || '';
        if (!customer.calls) customer.calls = [];
        return customer;
      });
    }
    res.writeHead(302, {Location:'/settings'});
    return res.end();
  }

  if (path === '/profile' && req.method === 'GET') {
    const num = canonicalCustomerNumber(user.role === 'admin' ? '+14642498042' : (user.number || Object.keys(data)[0] || ''));
    const c = (findCustomerEntry(data, num) || {}).data || {};
    const content = `<h1>Business profile</h1><div class="card"><form method="POST" action="/profile">
      <label>Business name</label><input name="business_name" value="${c.business_name||''}">
      <label>Greeting / Instructions for AI</label><textarea name="prompt" rows="8">${c.prompt||DEFAULT_PROMPT}</textarea>
      <button>Save profile</button></form></div>`;
    res.writeHead(200, {'Content-Type':'text/html'});
    return res.end(layout('Profile', content, session.email, user));
  }

  if (path === '/profile' && req.method === 'POST') {
    const body = parseForm(await readRawBody(req));
    const num = canonicalCustomerNumber(user.role === 'admin' ? '+14642498042' : (user.number || Object.keys(data)[0]));
    if (num) {
      await updateCustomer(num, customer => {
        customer.business_name = body.business_name || '';
        customer.prompt = body.prompt || DEFAULT_PROMPT;
        if (!customer.calls) customer.calls = [];
        return customer;
      });
    }
    res.writeHead(302, {Location:'/profile'});
    return res.end();
  }

  // Set prompt from bot
  

  // Webhook
  

  

  if (path === '/change-password' && req.method === 'GET') {
    const content = `<h1>Change password</h1><div class="card"><form method="POST" action="/change-password" onsubmit="return check()">
      <label>Current password</label><input name="current" type="password" required>
      <label>New password</label><input name="new" id="new" type="password" required>
      <label>Re-type password</label><input name="confirm" id="confirm" type="password" required>
      <label style="display:flex;align-items:center;gap:8px;margin:8px 0;"><input type="checkbox" onclick="toggle()"> Show passwords</label>
      <button>Update password</button></form>
      <script>
        function toggle(){['new','confirm','current'].forEach(id=>{const el=document.getElementById(id)||document.querySelector('[name=current]'); if(el) el.type=el.type==='password'?'text':'password';});}
        function check(){if(document.getElementById('new').value!==document.getElementById('confirm').value){alert('Passwords do not match');return false;}return true;}
      </script></div>`;
    res.writeHead(200, {'Content-Type':'text/html'});
    return res.end(layout('Change password', content, session.email, user));
  }

  if (path === '/change-password' && req.method === 'POST') {
    let body = {};
    const raw = await new Promise(r => { let b=''; req.on('data',c=>b+=c); req.on('end',()=>r(b)); });
    raw.split('&').forEach(p => { const [k,v]=p.split('='); body[decodeURIComponent(k)]=decodeURIComponent(v||''); });
    if (user.role === 'admin') {
      res.writeHead(200, {'Content-Type':'text/html'});
      return res.end(layout('Change password', `<div class="card"><p>Admin password is set with the ADMIN_PASSWORD environment variable and is not stored in the database.</p></div>`, session.email, user));
    }
    if (user.role === 'customer' && user.number && verifyPassword(body.current, user.password_hash)) {
      await updateCustomer(canonicalCustomerNumber(user.number), customer => {
        const login = customerLogin(customer) || { email: user.email, role: 'customer' };
        customer.login = {
          email: normalizeEmail(login.email || user.email),
          password_hash: hashPassword(body.new),
          role: 'customer'
        };
        if (!customer.calls) customer.calls = [];
        return customer;
      });
      res.writeHead(302, {Location:'/portal'});
      return res.end();
    }
    res.writeHead(200, {'Content-Type':'text/html'});
    return res.end(layout('Change password', `<div class="card"><p style="color:#b91c1c;">Current password incorrect. <a href="/change-password">Try again</a></p></div>`, session.email, user));
  }

  if (path === '/customers' && session) {
    if (user.role !== 'admin') { res.writeHead(403); return res.end('Forbidden'); }
    try {
      await normalizeStoredCustomers();
    } catch (err) {
      console.error('Customer number normalization failed', err.message || err);
    }
    const data = await loadCustomers();
    const rows = Object.entries(data).map(([num, c]) => 
      `<tr><td><a href="/view?number=${encodeURIComponent(num)}">${escapeHtml(c.business_name || num)}</a></td><td>${escapeHtml(num)}</td><td>${(c.calls||[]).length}</td><td>
        <form method="POST" action="/delete-customer" onsubmit="return confirm('Delete this customer and all of its calls? This cannot be undone.');" style="margin:0;">
          <input type="hidden" name="number" value="${escapeHtml(num)}">
          <button class="btn-danger" type="submit">Delete</button>
        </form>
      </td></tr>`
    ).join('');
    const content = `<h1>Customers</h1><div class="card"><table><thead><tr><th>Business</th><th>Number</th><th>Calls</th><th></th></tr></thead><tbody>${rows||'<tr><td colspan="4">No customers yet</td></tr>'}</tbody></table></div>`;
    res.writeHead(200, {'Content-Type':'text/html'});
    return res.end(layout('Customers', content, session.email, user));
  }

  if (path === '/view' && session) {
    if (user.role !== 'admin') { res.writeHead(403); return res.end('Forbidden'); }
    const num = canonicalCustomerNumber(url.searchParams.get('number'));
    const data = await loadCustomers();
    const match = findCustomerEntry(data, num);
    const c = (match && match.data) || {};
    const calls = (c.calls||[]).map(call => {
      return `<tr><td>${escapeHtml(call.time||'')}</td><td style="white-space:pre-wrap;">${escapeHtml(call.summary||'')}</td><td class="recording-cell">${recordingActionsHtml(call, num, '/view?number=' + encodeURIComponent(num))}</td></tr>`;
    }).join('');
    const content = `<h1>${escapeHtml(c.business_name || num)}</h1><p><a href="/customers">&larr; Back to customers</a></p>
      <div class="card"><h2>Calls</h2><table class="calls-table"><thead><tr><th>Time</th><th>Summary</th><th>Recording</th></tr></thead><tbody>${calls||'<tr><td colspan="3">No calls</td></tr>'}</tbody></table></div>
      <div class="card"><h2>Settings</h2>
        <form method="POST" action="/view-settings">
          <input type="hidden" name="number" value="${escapeHtml(num)}">
          <label>Summary mobile</label><input name="summary_mobile" value="${escapeHtml(c.summary_mobile||'')}">
          <label>Transfer number</label><input name="transfer_number" value="${escapeHtml(c.transfer_number||'')}">
          <button>Save settings</button>
        </form>
      </div>
      <div class="card"><h2>Profile</h2>
        <form method="POST" action="/view-profile">
          <input type="hidden" name="number" value="${escapeHtml(num)}">
          <label>Business name</label><input name="business_name" value="${escapeHtml(c.business_name||'')}">
          <label>AI Prompt / Greeting</label><textarea name="prompt" rows="6">${escapeHtml(c.prompt||'')}</textarea>
          <button>Save profile</button>
        </form>
      </div>
      <div class="card">
        <form method="POST" action="/delete-customer" onsubmit="return confirm('Delete this customer and all of its calls? This cannot be undone.');">
          <input type="hidden" name="number" value="${escapeHtml(num)}">
          <button class="btn-danger" type="submit">Delete customer</button>
        </form>
      </div>`;
    res.writeHead(200, {'Content-Type':'text/html'});
    return res.end(layout((c.business_name||num).replace(/\+/g, " "), content, session.email, user));
  }

  if (path === '/view-settings' && req.method === 'POST' && session) {
    if (user.role !== 'admin') { res.writeHead(403); return res.end('Forbidden'); }
    const body = parseForm(await readRawBody(req));
    const num = canonicalCustomerNumber(body.number);
    if (num) {
      await updateCustomer(num, customer => {
        customer.summary_mobile = canonicalCustomerNumber(body.summary_mobile) || body.summary_mobile || '';
        customer.transfer_number = canonicalCustomerNumber(body.transfer_number) || body.transfer_number || '';
        if (!customer.calls) customer.calls = [];
        return customer;
      });
    }
    res.writeHead(302, { Location: '/view?number=' + encodeURIComponent(num) });
    return res.end();
  }

  if (path === '/view-profile' && req.method === 'POST' && session) {
    if (user.role !== 'admin') { res.writeHead(403); return res.end('Forbidden'); }
    const body = parseForm(await readRawBody(req));
    const num = canonicalCustomerNumber(body.number);
    if (num) {
      await updateCustomer(num, customer => {
        customer.business_name = body.business_name || '';
        customer.prompt = body.prompt || '';
        if (!customer.calls) customer.calls = [];
        return customer;
      });
    }
    res.writeHead(302, { Location: '/view?number=' + encodeURIComponent(num) });
    return res.end();
  }

  if (path === '/delete-call' && req.method === 'POST' && session) {
    const body = parseForm(await readRawBody(req));
    const callId = String(body.call_id || '').trim();
    const requestedNumber = canonicalCustomerNumber(body.number);
    const fallbackRedirect = user.role === 'admin' && requestedNumber
      ? `/view?number=${encodeURIComponent(requestedNumber)}`
      : '/portal';
    const redirectTo = safeCallDeleteRedirect(body.redirect, fallbackRedirect);
    if (!callId) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      return res.end('missing call');
    }
    let ownerNumber = requestedNumber;
    if (user.role === 'admin') {
      if (!ownerNumber) {
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        return res.end('missing number');
      }
    } else if (user.role === 'customer' && user.number) {
      ownerNumber = canonicalCustomerNumber(user.number);
      if (requestedNumber && !numbersMatch(requestedNumber, ownerNumber)) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        return res.end('Forbidden');
      }
    } else {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end('Forbidden');
    }
    const customer = (await loadCustomer(ownerNumber)) || {};
    const calls = Array.isArray(customer.calls) ? customer.calls : [];
    const match = calls.find(call => callStableId(call) === callId || (call && call.id && String(call.id) === callId));
    if (!match) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('call not found');
    }
    const recordingSid = recordingSidFromCall(match);
    if (recordingSid) await deleteTwilioRecording(recordingSid);
    await updateCustomer(ownerNumber, current => {
      current.calls = (current.calls || []).filter(call => callStableId(call) !== callId && !(call && call.id && String(call.id) === callId));
      return current;
    });
    console.log('Deleted call', callId, 'for', ownerNumber, 'by', session.email);
    res.writeHead(302, { Location: redirectTo });
    return res.end();
  }

  if (path === '/delete-customer' && req.method === 'POST' && session) {
    if (user.role !== 'admin') { res.writeHead(403); return res.end('Forbidden'); }
    const body = parseForm(await readRawBody(req));
    const num = canonicalCustomerNumber(body.number);
    if (num) {
      const all = await loadCustomersRaw();
      for (const key of Object.keys(all || {})) {
        if (key === num || canonicalCustomerNumber(key) === num) {
          await deleteCustomerRecord(key);
        }
      }
      console.log('Admin deleted customer', num, 'by', session.email);
    }
    res.writeHead(302, { Location: '/customers' });
    return res.end();
  }

  res.writeHead(404); res.end();
  } catch (err) {
    console.error('Request failed', err.message || err);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('server error');
    }
  }
});


// Recordings:
// - TwiML Dial numbers POST /recording with CallSid + RecordingSid (no To field).
//   The server looks up the Twilio call, extracts the E.164 number from `to`,
//   and attaches the recording to the matching portal call (or creates one).
// - Elastic SIP Trunk numbers send no callback. After SUMMARY_READY the server
//   retries a Twilio Calls/Recordings lookup and attaches the same way.
// - Portal Play links go to GET /recordings/:recordingSid, which streams the
//   mp3 from Twilio after checking the logged-in user owns that number.

if (require.main === module) {
  logStartupWarnings();
  normalizeStoredCustomers()
    .catch(err => console.error('Customer number normalization failed', err.message || err))
    .finally(() => {
      server.listen(PORT, () => console.log(`Professional portal on port ${PORT}`));
    });
}

module.exports = {
  server,
  extractE164,
  attachRecordingToData,
  recordingAlreadyAttached,
  findRecordingOwner,
  playHref,
  callStableId,
  recordingSidFromCall,
  callEntryTimeMs,
  savePortalCall,
  MATCH_WINDOW_MS,
  sendSms,
  stripCallTokens,
  sanitizeGsm7,
  clipSms,
  formatSmsBody,
  fallbackSummary,
  collectCallTranscript,
  callerSpeechText,
  generateShortSummary,
  SMS_MAX_CHARS,
  SHORT_SUMMARY_MAX_CHARS,
  MISSED_CALL_SUMMARY,
  normalizePhoneNumber,
  canonicalCustomerNumber,
  normalizeCustomerPhoneFields,
  parseForm,
  mergeCustomerRecords,
  normalizeStoredCustomers,
  mapPlanToPriceId,
  setStripeClientForTests,
  stripeCheckoutConfigured,
  resetCheckoutRateLimitForTests
};
