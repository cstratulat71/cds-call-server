const http = require('http');
const WebSocket = require('ws');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');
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
const WEBSITE_USER_AGENT = 'Mozilla/5.0 (compatible; CDSCallServices/1.0; +https://cdscalls.com)';
const WEBSITE_TIMEOUT_MS = 8000;
const WEBSITE_MAX_BYTES = 500 * 1024;
const WEBSITE_MAX_EXTRA_PAGES = 4;
const WEBSITE_MAX_REDIRECTS = 3;
const WEBSITE_SUMMARY_MAX_CHARS = 2500;
const WEBSITE_TEXT_MAX_CHARS = 20000;
const XAI_WEBSITE_TIMEOUT_MS = 20000;
const WEBSITE_PAGE_KEYWORDS = ['about', 'service', 'pricing', 'price', 'contact', 'faq', 'hours', 'hour'];
const WEBSITE_FETCH_ERROR = 'We saved your details, but could not read the website. The AI instructions were left unchanged.';
const WEBSITE_INVALID_ERROR = 'Please enter a valid website address, such as https://example.com';
const SUMMARY_EMAIL_INVALID_ERROR = 'Please enter a valid email address for call summaries.';
const SUMMARY_EMAIL_MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const SUMMARY_EMAIL_FALLBACK_MS = 11 * 60 * 1000;
const RECORDING_DOWNLOAD_TIMEOUT_MS = 15000;
const DEFAULT_EMAIL_FROM = 'hello@cdscalls.com';
const DEFAULT_EMAIL_FROM_NAME = 'CDS Call Services';
const DEFAULT_PORTAL_BASE_URL = 'https://cds-call-server.onrender.com';
const SUMMARY_EMAIL_TIMERS = new Map();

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
    if (!next.summary_email && extra.business_email) next.summary_email = extra.business_email;
    if (extra.website) next.website = extra.website;
    if (extra.website_summary) next.website_summary = extra.website_summary;
    if (extra.website_fetched_at) next.website_fetched_at = extra.website_fetched_at;
  } else {
    for (const field of ['business_name', 'prompt', 'summary_mobile', 'summary_email', 'transfer_number', 'website', 'website_summary', 'website_fetched_at']) {
      if (!next[field] && extra[field]) next[field] = extra[field];
    }
    if (!next.summary_email && extra.business_email) next.summary_email = extra.business_email;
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
  if (!brevoApiKey()) {
    console.warn('WARNING: BREVO_API_KEY is not set. Call summary emails will be skipped.');
  } else {
    console.log('Call summary emails enabled');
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

let websiteFetchImpl = (...args) => fetch(...args);
let websiteLookupImpl = (hostname, options) => dns.lookup(hostname, options);
let websiteSummarizerOverride = null;
const WEBSITE_REFRESH_JOBS = new Map();
const WEBSITE_REFRESH_RESULTS = new Map();

function setWebsiteFetchForTests(fn) {
  websiteFetchImpl = fn || ((...args) => fetch(...args));
}
function setWebsiteLookupForTests(fn) {
  websiteLookupImpl = fn || ((hostname, options) => dns.lookup(hostname, options));
}
function setWebsiteSummarizerForTests(fn) {
  websiteSummarizerOverride = fn || null;
}
function waitForWebsiteRefreshForTests(number) {
  const canonical = canonicalCustomerNumber(number) || String(number || '');
  if (WEBSITE_REFRESH_JOBS.has(canonical)) return WEBSITE_REFRESH_JOBS.get(canonical);
  if (WEBSITE_REFRESH_RESULTS.has(canonical)) return Promise.resolve(WEBSITE_REFRESH_RESULTS.get(canonical));
  return Promise.resolve({ ok: true, skipped: true });
}

function isValidSummaryEmail(value) {
  const email = normalizeEmail(value);
  if (!email) return true;
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}
function normalizeSummaryEmail(value) {
  const email = normalizeEmail(value);
  if (!email) return '';
  return isValidSummaryEmail(email) ? email : null;
}
function customerSummaryEmail(customer) {
  return normalizeSummaryEmail((customer && (customer.summary_email || customer.business_email)) || '') || '';
}
function summaryEmailPlaceholder(customer, fallbackEmail) {
  const login = customerLogin(customer);
  return (login && login.email) || normalizeEmail(fallbackEmail) || '';
}
function normalizeWebsiteUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return { ok: true, url: '' };
  let candidate = raw;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate)) candidate = `https://${candidate}`;
  let parsed;
  try { parsed = new URL(candidate); } catch { return { ok: false, url: '', error: WEBSITE_INVALID_ERROR }; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, url: '', error: WEBSITE_INVALID_ERROR };
  }
  if (!parsed.hostname) return { ok: false, url: '', error: WEBSITE_INVALID_ERROR };
  parsed.hash = '';
  return { ok: true, url: parsed.toString() };
}
function ipv4ToInt(ip) {
  const parts = String(ip || '').split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return (((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]) >>> 0;
}
function ipv4InCidr(ipInt, base, bits) {
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipInt & mask) === (ipv4ToInt(base) & mask);
}
function isPrivateIpv4(ip) {
  const n = ipv4ToInt(ip);
  if (n == null) return true;
  return ipv4InCidr(n, '0.0.0.0', 8)
    || ipv4InCidr(n, '10.0.0.0', 8)
    || ipv4InCidr(n, '100.64.0.0', 10)
    || ipv4InCidr(n, '127.0.0.0', 8)
    || ipv4InCidr(n, '169.254.0.0', 16)
    || ipv4InCidr(n, '172.16.0.0', 12)
    || ipv4InCidr(n, '192.0.0.0', 24)
    || ipv4InCidr(n, '192.0.2.0', 24)
    || ipv4InCidr(n, '192.168.0.0', 16)
    || ipv4InCidr(n, '198.18.0.0', 15)
    || ipv4InCidr(n, '198.51.100.0', 24)
    || ipv4InCidr(n, '203.0.113.0', 24)
    || ipv4InCidr(n, '224.0.0.0', 4)
    || ipv4InCidr(n, '240.0.0.0', 4);
}
function expandIpv6(ip) {
  const raw = String(ip || '').toLowerCase();
  if (!raw.includes(':')) return '';
  const [head, tail] = raw.split('::');
  const headParts = head ? head.split(':') : [];
  const tailParts = tail ? tail.split(':') : [];
  if (raw.includes('::')) {
    const missing = 8 - headParts.length - tailParts.length;
    if (missing < 0) return '';
    return [...headParts, ...Array(missing).fill('0'), ...tailParts].map(part => part.padStart(4, '0')).join(':');
  }
  if (headParts.length !== 8) return '';
  return headParts.map(part => part.padStart(4, '0')).join(':');
}
function isPrivateIp(ip) {
  const value = String(ip || '').trim().toLowerCase();
  if (!value) return true;
  if (net.isIP(value) === 4) return isPrivateIpv4(value);
  if (net.isIP(value) !== 6) return true;
  const mapped = value.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateIpv4(mapped[1]);
  const expanded = expandIpv6(value);
  if (!expanded) return true;
  if (expanded === '0000:0000:0000:0000:0000:0000:0000:0001' || expanded === '0000:0000:0000:0000:0000:0000:0000:0000') return true;
  const first = parseInt(expanded.slice(0, 4), 16);
  if ((first & 0xfe00) === 0xfc00) return true;
  if ((first & 0xffc0) === 0xfe80) return true;
  if (expanded.startsWith('2001:0db8:')) return true;
  return false;
}
function hostnameLooksPrivate(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/\.$/, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;
  if (host === 'metadata.google.internal' || host === 'metadata') return true;
  if (net.isIP(host)) return isPrivateIp(host);
  return false;
}
async function assertPublicHttpUrl(urlString) {
  let parsed;
  try { parsed = new URL(urlString); } catch {
    const err = new Error('invalid website url');
    err.code = 'WEBSITE_BLOCKED';
    throw err;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    const err = new Error('blocked website scheme');
    err.code = 'WEBSITE_BLOCKED';
    throw err;
  }
  if (parsed.username || parsed.password) {
    const err = new Error('blocked website credentials');
    err.code = 'WEBSITE_BLOCKED';
    throw err;
  }
  if (hostnameLooksPrivate(parsed.hostname)) {
    const err = new Error('blocked private website host');
    err.code = 'WEBSITE_BLOCKED';
    throw err;
  }
  let records;
  try {
    records = await websiteLookupImpl(parsed.hostname, { all: true });
  } catch (err) {
    const lookupErr = new Error('website host lookup failed');
    lookupErr.code = 'WEBSITE_FETCH';
    lookupErr.cause = err;
    throw lookupErr;
  }
  const addresses = Array.isArray(records) ? records : [records];
  if (!addresses.length) {
    const err = new Error('website host lookup failed');
    err.code = 'WEBSITE_FETCH';
    throw err;
  }
  for (const record of addresses) {
    const address = record && record.address ? record.address : record;
    if (isPrivateIp(address)) {
      const err = new Error('blocked private website address');
      err.code = 'WEBSITE_BLOCKED';
      throw err;
    }
  }
  return parsed;
}
function decodeHtmlEntities(text) {
  return String(text || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => {
      const n = Number(code);
      return n > 0 && n < 65536 ? String.fromCharCode(n) : ' ';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => {
      const n = parseInt(code, 16);
      return n > 0 && n < 65536 ? String.fromCharCode(n) : ' ';
    });
}
function htmlToText(html) {
  return decodeHtmlEntities(String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(p|div|h[1-6]|li|tr|section|article|header|footer|br)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' '))
    .replace(/\s+\n/g, '\n')
    .trim();
}
function sameWebsiteHost(left, right) {
  const normalize = host => String(host || '').trim().toLowerCase().replace(/^www\./, '');
  return Boolean(normalize(left)) && normalize(left) === normalize(right);
}
function extractWebsiteLinks(html, baseUrl) {
  const links = [];
  const seen = new Set();
  const re = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>/gi;
  let match;
  while ((match = re.exec(String(html || '')))) {
    let resolved;
    try { resolved = new URL(match[1], baseUrl); } catch { continue; }
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') continue;
    resolved.hash = '';
    const href = resolved.toString();
    if (seen.has(href)) continue;
    seen.add(href);
    links.push(resolved);
  }
  return links;
}
function scoreWebsiteLink(url) {
  const haystack = `${url.pathname} ${url.search}`.toLowerCase();
  let score = 0;
  for (const keyword of WEBSITE_PAGE_KEYWORDS) {
    if (haystack.includes(keyword)) score += 1;
  }
  return score;
}
function pickInternalWebsitePages(html, homepageUrl, limit = WEBSITE_MAX_EXTRA_PAGES) {
  let homepage;
  try { homepage = new URL(homepageUrl); } catch { return []; }
  const ranked = extractWebsiteLinks(html, homepageUrl)
    .filter(link => sameWebsiteHost(link.hostname, homepage.hostname))
    .filter(link => link.toString() !== homepage.toString())
    .map(link => ({ url: link.toString(), score: scoreWebsiteLink(link) }))
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || a.url.localeCompare(b.url));
  const picked = [];
  const seen = new Set();
  for (const item of ranked) {
    if (seen.has(item.url)) continue;
    seen.add(item.url);
    picked.push(item.url);
    if (picked.length >= limit) break;
  }
  return picked;
}
async function readFetchBodyLimited(res, limit) {
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) {
        try { await reader.cancel(); } catch {}
        const err = new Error('website page too large');
        err.code = 'WEBSITE_FETCH';
        throw err;
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  const text = typeof res.text === 'function' ? await res.text() : '';
  if (Buffer.byteLength(text) > limit) {
    const err = new Error('website page too large');
    err.code = 'WEBSITE_FETCH';
    throw err;
  }
  return text;
}
async function fetchWebsitePage(urlString) {
  let current = urlString;
  for (let hop = 0; hop <= WEBSITE_MAX_REDIRECTS; hop++) {
    await assertPublicHttpUrl(current);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), WEBSITE_TIMEOUT_MS);
    try {
      const res = await websiteFetchImpl(current, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent': WEBSITE_USER_AGENT,
          Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8'
        }
      });
      const status = res.status || res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(status)) {
        const location = res.headers && typeof res.headers.get === 'function'
          ? res.headers.get('location')
          : (res.headers && (res.headers.location || res.headers.Location));
        if (!location) {
          const err = new Error('website redirect missing location');
          err.code = 'WEBSITE_FETCH';
          throw err;
        }
        current = new URL(location, current).toString();
        continue;
      }
      if (status < 200 || status >= 300) {
        const err = new Error(`website fetch failed (${status})`);
        err.code = 'WEBSITE_FETCH';
        throw err;
      }
      const html = await readFetchBodyLimited(res, WEBSITE_MAX_BYTES);
      return { url: current, html };
    } catch (err) {
      if (err && err.code) throw err;
      const wrapped = new Error(err && err.name === 'AbortError' ? 'website fetch timed out' : 'website fetch failed');
      wrapped.code = 'WEBSITE_FETCH';
      wrapped.cause = err;
      throw wrapped;
    } finally {
      clearTimeout(timer);
    }
  }
  const err = new Error('too many website redirects');
  err.code = 'WEBSITE_FETCH';
  throw err;
}
function clipWebsiteSummary(text) {
  return stripCallTokens(String(text || '').replace(/[*_`#]+/g, '')).slice(0, WEBSITE_SUMMARY_MAX_CHARS).trim();
}
function summarizeWebsiteText(pageText, { businessName, website } = {}) {
  if (websiteSummarizerOverride) {
    return Promise.resolve(websiteSummarizerOverride(pageText, { businessName, website }));
  }
  return new Promise(resolve => {
    if (!XAI_API_KEY) {
      console.log('Website summary skipped; XAI_API_KEY missing');
      return resolve('');
    }
    const payload = JSON.stringify({
      model: XAI_SUMMARY_MODEL,
      temperature: 0.1,
      max_completion_tokens: 700,
      reasoning_effort: 'low',
      messages: [
        {
          role: 'system',
          content: 'Extract a concise factual business knowledge block from the website text. Include only facts that are explicitly stated: services, service area, hours, prices if stated, contact details, and FAQs. Do not invent, guess, or add marketing language. If a detail is missing, omit it. Plain text only, no markdown, under 2500 characters.'
        },
        {
          role: 'user',
          content: `Business: ${businessName || 'unknown'}\nWebsite: ${website || 'unknown'}\nWebsite text:\n${String(pageText || '').slice(0, WEBSITE_TEXT_MAX_CHARS)}`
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
          console.error('xAI website summary error', res.statusCode, b);
          return resolve('');
        }
        try {
          const json = JSON.parse(b || '{}');
          const content = json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content;
          const text = Array.isArray(content)
            ? content.map(part => (typeof part === 'string' ? part : part && part.text) || '').join(' ')
            : String(content || '');
          resolve(clipWebsiteSummary(text));
        } catch (err) {
          console.error('xAI website summary parse error', err.message || err);
          resolve('');
        }
      });
    });
    req.setTimeout(XAI_WEBSITE_TIMEOUT_MS, () => {
      console.error('xAI website summary timed out');
      req.destroy();
      resolve('');
    });
    req.on('error', err => {
      console.error('xAI website summary request failed', err.message || err);
      resolve('');
    });
    req.write(payload);
    req.end();
  });
}
function buildCustomerInstructions(customer) {
  const base = String((customer && customer.prompt) || DEFAULT_PROMPT);
  const parts = [base];
  const summary = String((customer && customer.website_summary) || '').trim();
  if (summary) {
    parts.push(`Business knowledge (from the business website; use it to answer questions, and if something isn't covered, offer to take a message): ${summary}`);
  }
  return parts.join('\n\n');
}
async function collectWebsiteText(website) {
  const homepage = await fetchWebsitePage(website);
  const pages = [{ url: homepage.url, text: htmlToText(homepage.html) }];
  const extraUrls = pickInternalWebsitePages(homepage.html, homepage.url);
  const extras = await Promise.all(extraUrls.map(async url => {
    try {
      const page = await fetchWebsitePage(url);
      return { url: page.url, text: htmlToText(page.html) };
    } catch (err) {
      console.error('Website extra page fetch failed', url, err.message || err);
      return null;
    }
  }));
  for (const extra of extras) {
    if (extra && extra.text) pages.push(extra);
  }
  return pages
    .map(page => `Page: ${page.url}\n${page.text}`)
    .join('\n\n')
    .slice(0, WEBSITE_TEXT_MAX_CHARS)
    .trim();
}
async function refreshCustomerWebsiteKnowledge(number) {
  const canonical = canonicalCustomerNumber(number);
  if (!canonical) return { ok: false, error: WEBSITE_FETCH_ERROR };
  const customer = (await loadCustomer(canonical)) || {};
  const website = String(customer.website || '').trim();
  if (!website) {
    await updateCustomer(canonical, current => {
      current.website_summary = '';
      current.website_fetched_at = '';
      if (!current.calls) current.calls = [];
      return current;
    });
    return { ok: true, cleared: true };
  }
  try {
    const pageText = await collectWebsiteText(website);
    if (!pageText) throw new Error('website text empty');
    const summary = await summarizeWebsiteText(pageText, {
      businessName: customer.business_name || '',
      website
    });
    if (!summary) throw new Error('website summary empty');
    let applied = false;
    await updateCustomer(canonical, current => {
      if (String(current.website || '').trim() !== website) return current;
      current.website_summary = summary;
      current.website_fetched_at = new Date().toISOString();
      if (!current.calls) current.calls = [];
      applied = true;
      return current;
    });
    if (!applied) return { ok: false, error: WEBSITE_FETCH_ERROR, stale: true };
    console.log('Updated website knowledge for', canonical);
    return { ok: true, summary };
  } catch (err) {
    console.error('Website knowledge refresh failed', canonical, err.message || err);
    return { ok: false, error: WEBSITE_FETCH_ERROR };
  }
}
function queueWebsiteRefresh(number) {
  const canonical = canonicalCustomerNumber(number);
  if (!canonical) return Promise.resolve({ ok: false, error: WEBSITE_FETCH_ERROR });
  const job = refreshCustomerWebsiteKnowledge(canonical)
    .catch(err => {
      console.error('Website knowledge refresh failed', canonical, err.message || err);
      return { ok: false, error: WEBSITE_FETCH_ERROR };
    })
    .then(result => {
      WEBSITE_REFRESH_RESULTS.set(canonical, result);
      return result;
    })
    .finally(() => {
      if (WEBSITE_REFRESH_JOBS.get(canonical) === job) WEBSITE_REFRESH_JOBS.delete(canonical);
    });
  WEBSITE_REFRESH_JOBS.set(canonical, job);
  return job;
}
function websiteNoticeHtml(searchParams) {
  const error = searchParams && searchParams.get('website_error');
  const invalid = searchParams && searchParams.get('website_invalid');
  const saved = searchParams && searchParams.get('website_saved');
  if (invalid) return `<p style="color:#b91c1c;">${escapeHtml(WEBSITE_INVALID_ERROR)}</p>`;
  if (error) return `<p style="color:#b91c1c;">${escapeHtml(WEBSITE_FETCH_ERROR)}</p>`;
  if (saved) return `<p style="color:#065f46;">Website knowledge updated. The AI will use it on the next call.</p>`;
  return '';
}
function summaryEmailNoticeHtml(searchParams) {
  if (searchParams && searchParams.get('email_invalid')) {
    return `<p style="color:#b91c1c;">${escapeHtml(SUMMARY_EMAIL_INVALID_ERROR)}</p>`;
  }
  return '';
}
function websiteKnowledgeHtml(customer) {
  const summary = String((customer && customer.website_summary) || '').trim();
  const fetched = String((customer && customer.website_fetched_at) || '').trim();
  if (!summary) return '';
  return `<p style="color:#4b5563;font-size:0.9rem;">Last read from the website${fetched ? ` on ${escapeHtml(fetched)}` : ''}.</p>
    <details><summary>Business knowledge used by the AI</summary><div style="white-space:pre-wrap;margin-top:8px;">${escapeHtml(summary)}</div></details>`;
}
async function applyWebsiteField(customer, rawWebsite) {
  const normalized = normalizeWebsiteUrl(rawWebsite);
  if (!normalized.ok) return { ok: false, error: 'invalid', customer };
  const previous = String(customer.website || '').trim();
  customer.website = normalized.url;
  if (!normalized.url) {
    customer.website_summary = '';
    customer.website_fetched_at = '';
    return { ok: true, refresh: false, customer };
  }
  const changed = previous !== normalized.url;
  const missingSummary = !String(customer.website_summary || '').trim();
  return { ok: true, refresh: changed || missingSummary, customer };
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
  let savedCall = null;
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
      savedCall = latest;
      console.log('Filled summary onto existing recording entry for', number);
    } else {
      savedCall = { id: newCallId(), time, timeIso, summary, transcript, recording: '' };
      customer.calls.unshift(savedCall);
    }
    if (extra.caller) savedCall.caller = extra.caller;
    if (extra.transferred) savedCall.transferred = true;
    if (extra.summaryEmailPending) savedCall.summaryEmailStatus = savedCall.summaryEmailStatus || 'pending';
    if (customer.calls.length > 100) customer.calls.length = 100;
    return customer;
  });
  console.log('Saved call entry for', number, 'at', timeIso);
  scheduleRecordingLookup(number);
  return savedCall;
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
        callStartMs: startMs,
        caller: extractE164(call.from) || call.from || ''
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
  LOOKUP_DELAYS_MS.forEach((delay, index) => {
    const lastLookup = index === LOOKUP_DELAYS_MS.length - 1;
    setTimeout(() => {
      lookupAndAttachRecordings(number)
        .catch(err => console.error('Recording lookup failed for', number, err.message || err))
        .finally(() => {
          flushPendingSummaryEmails(number, { allowWithoutRecording: lastLookup })
            .catch(err => console.error('Summary email flush failed', number, err.message || err));
        });
    }, delay);
  });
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

async function attachRecordingForNumber({ number, recordingSid, callSid, callStartMs, caller }) {
  number = canonicalCustomerNumber(number);
  const all = await loadCustomers();
  if (recordingAlreadyAttached(all, recordingSid)) return { attached: false, reason: 'duplicate' };
  const result = await withCustomerLock(number, async () => {
    const latestAll = await loadCustomers();
    if (recordingAlreadyAttached(latestAll, recordingSid)) return { attached: false, reason: 'duplicate' };
    const fresh = (await loadCustomer(number)) || latestAll[number] || { calls: [] };
    latestAll[number] = {
      ...fresh,
      calls: Array.isArray(fresh.calls) ? fresh.calls.slice() : []
    };
    const attached = attachRecordingToData(latestAll, { number, recordingSid, callSid, callStartMs });
    if (attached.attached) {
      const call = latestAll[number].calls[attached.index];
      if (call && caller && !call.caller) call.caller = caller;
      await saveCustomer(number, latestAll[number]);
      await deleteCustomerAliases(number);
    }
    return attached;
  });
  if (result && result.attached) {
    flushPendingSummaryEmails(number).catch(err => console.error('Summary email flush failed', number, err.message || err));
  }
  return result;
}

let brevoFetchImpl = (...args) => fetch(...args);
let recordingDownloadOverride = null;

function setBrevoFetchForTests(fn) {
  brevoFetchImpl = fn || ((...args) => fetch(...args));
}
function setRecordingDownloadForTests(fn) {
  recordingDownloadOverride = fn || null;
}
function clearSummaryEmailTimersForTests() {
  for (const timer of SUMMARY_EMAIL_TIMERS.values()) clearTimeout(timer);
  SUMMARY_EMAIL_TIMERS.clear();
}
function brevoApiKey() {
  return String(process.env.BREVO_API_KEY || '').trim();
}
function emailFromAddress() {
  return String(process.env.EMAIL_FROM || DEFAULT_EMAIL_FROM).trim() || DEFAULT_EMAIL_FROM;
}
function emailFromName() {
  return String(process.env.EMAIL_FROM_NAME || DEFAULT_EMAIL_FROM_NAME).trim() || DEFAULT_EMAIL_FROM_NAME;
}
function portalCallsUrl() {
  const base = String(process.env.PUBLIC_BASE_URL || process.env.RENDER_EXTERNAL_URL || DEFAULT_PORTAL_BASE_URL).replace(/\/$/, '');
  return `${base}/portal`;
}
function formatCallEmailTime(timeIso, customer) {
  const date = new Date(timeIso || Date.now());
  const safeDate = Number.isNaN(date.getTime()) ? new Date() : date;
  const tz = customer && (customer.timezone || customer.time_zone || customer.timeZone);
  if (tz) {
    try {
      return `${safeDate.toLocaleString('en-US', { timeZone: String(tz) })} (${tz})`;
    } catch (err) {
      console.error('Invalid customer timezone', tz, err.message || err);
    }
  }
  return `${safeDate.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '')} UTC`;
}
function extractCallerNumber(event) {
  const data = (event && event.data) || {};
  let from = data.from || data.caller || data.from_number || data.caller_number || '';
  if (!from && Array.isArray(data.sip_headers)) {
    const header = data.sip_headers.find(h => String(h.name || '').toLowerCase() === 'from');
    if (header) from = header.value || '';
  }
  const match = String(from || '').match(/\+\d{8,15}/);
  return canonicalCustomerNumber(match ? match[0] : from) || String(from || '').trim();
}
function buildCallSummaryEmail({ customer, call, attachmentIncluded }) {
  const businessName = (customer && customer.business_name) || 'CDS Call Services';
  const caller = (call && call.caller) || 'unknown caller';
  const summary = String((call && call.summary) || '').trim();
  const transcript = String((call && call.transcript) || '').trim();
  const smsStyle = formatSmsBody(businessName, summary.replace(/^Ended early:\s*/, ''), /^Ended early:/.test(summary));
  const portal = portalCallsUrl();
  let recordingLine = `The recording was not ready yet. You can check your calls page for it: ${portal}`;
  if (attachmentIncluded) recordingLine = 'The call recording is attached as an MP3.';
  else if (call && call.recordingSid) recordingLine = `The recording is available on your calls page: ${portal}`;
  const text = [
    `Caller: ${caller}`,
    `Time: ${formatCallEmailTime(call && (call.timeIso || call.time), customer)}`,
    `Business: ${businessName}`,
    '',
    'Summary:',
    summary || smsStyle,
    transcript && transcript !== summary ? `\nCall details:\n${transcript}` : '',
    '',
    recordingLine
  ].filter(part => part !== '').join('\n');
  const html = `<p><strong>Caller:</strong> ${escapeHtml(caller)}</p>
    <p><strong>Time:</strong> ${escapeHtml(formatCallEmailTime(call && (call.timeIso || call.time), customer))}</p>
    <p><strong>Business:</strong> ${escapeHtml(businessName)}</p>
    <p><strong>Summary:</strong><br>${escapeHtml(summary || smsStyle).replace(/\n/g, '<br>')}</p>
    ${transcript && transcript !== summary ? `<p><strong>Call details:</strong><br>${escapeHtml(transcript).replace(/\n/g, '<br>')}</p>` : ''}
    <p>${escapeHtml(recordingLine).replace(portal, `<a href="${escapeHtml(portal)}">${escapeHtml(portal)}</a>`)}</p>`;
  return {
    subject: `New call from ${caller} - ${businessName}`,
    text,
    html
  };
}
function downloadTwilioRecordingMp3(recordingSid, redirectsLeft = 3, mediaUrl) {
  if (recordingDownloadOverride) return Promise.resolve(recordingDownloadOverride(recordingSid));
  return new Promise(resolve => {
    if (!recordingSid || !TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN) {
      return resolve(null);
    }
    const url = mediaUrl
      ? new URL(mediaUrl)
      : new URL(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Recordings/${recordingSid}.mp3`);
    const headers = url.hostname === 'api.twilio.com' ? { Authorization: twilioAuthHeader() } : {};
    const client = url.protocol === 'http:' ? http : https;
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const req = client.request({ hostname: url.hostname, path: url.pathname + url.search, method: 'GET', headers }, twilioRes => {
      if ([301, 302, 303, 307, 308].includes(twilioRes.statusCode) && twilioRes.headers.location && redirectsLeft > 0) {
        twilioRes.resume();
        const next = new URL(twilioRes.headers.location, url).toString();
        clearTimeout(timer);
        settled = true;
        return resolve(downloadTwilioRecordingMp3(recordingSid, redirectsLeft - 1, next));
      }
      if (twilioRes.statusCode !== 200) {
        twilioRes.resume();
        console.error('Twilio recording download failed', recordingSid, twilioRes.statusCode);
        return finish(null);
      }
      const chunks = [];
      let size = 0;
      let tooLarge = false;
      twilioRes.on('data', chunk => {
        size += chunk.length;
        if (size > SUMMARY_EMAIL_MAX_ATTACHMENT_BYTES) {
          tooLarge = true;
          twilioRes.resume();
          return;
        }
        if (!tooLarge) chunks.push(chunk);
      });
      twilioRes.on('end', () => {
        if (tooLarge) return finish({ tooLarge: true, buffer: null });
        finish({ tooLarge: false, buffer: Buffer.concat(chunks) });
      });
    });
    const timer = setTimeout(() => {
      console.error('Twilio recording download timed out', recordingSid);
      req.destroy();
      finish(null);
    }, RECORDING_DOWNLOAD_TIMEOUT_MS);
    req.on('error', err => {
      console.error('Twilio recording download error', recordingSid, err.message || err);
      finish(null);
    });
    req.end();
  });
}
async function sendBrevoEmail({ to, subject, text, html, attachment }) {
  const key = brevoApiKey();
  if (!key) {
    console.log('Summary email skipped; BREVO_API_KEY missing');
    return { sent: false, reason: 'missing-key' };
  }
  const payload = {
    sender: { name: emailFromName(), email: emailFromAddress() },
    to: [{ email: to }],
    subject,
    textContent: text,
    htmlContent: html
  };
  if (attachment && attachment.content && attachment.name) payload.attachment = [attachment];
  const res = await brevoFetchImpl('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'api-key': key,
      'content-type': 'application/json'
    },
    body: JSON.stringify(payload)
  });
  const body = typeof res.text === 'function' ? await res.text() : '';
  const status = res.status || 0;
  if (!res.ok && !(status >= 200 && status < 300)) {
    console.error('Summary email Brevo status', status, 'error body', body);
    throw new Error(`Brevo send failed (${status}) ${body}`);
  }
  console.log('Summary email Brevo status', status, body ? `body ${body}` : 'body empty');
  return { sent: true, status };
}
function summaryEmailTimerKey(number, callId) {
  return `${canonicalCustomerNumber(number) || number}:${callId || ''}`;
}
function scheduleSummaryEmailFallback(number, callId) {
  const key = summaryEmailTimerKey(number, callId);
  if (SUMMARY_EMAIL_TIMERS.has(key)) return;
  const timer = setTimeout(() => {
    SUMMARY_EMAIL_TIMERS.delete(key);
    sendPendingCallSummaryEmail(number, callId, { allowWithoutRecording: true })
      .catch(err => console.error('Summary email fallback failed', number, err.message || err));
  }, SUMMARY_EMAIL_FALLBACK_MS);
  SUMMARY_EMAIL_TIMERS.set(key, timer);
}
function logSummaryEmailDecision(decision, details = {}) {
  console.log('Summary email decision', decision, details);
}
async function sendPendingCallSummaryEmail(number, callId, { allowWithoutRecording = false } = {}) {
  number = canonicalCustomerNumber(number);
  if (!number || !callId) {
    logSummaryEmailDecision('missing-call', { number: number || '', callId: callId || '' });
    return { sent: false, reason: 'missing-call' };
  }
  const customer = (await loadCustomer(number)) || {};
  const calls = Array.isArray(customer.calls) ? customer.calls : [];
  const call = calls.find(entry => callStableId(entry) === callId || (entry && entry.id && String(entry.id) === String(callId)));
  if (!call) {
    logSummaryEmailDecision('missing-call', { number, callId });
    return { sent: false, reason: 'missing-call' };
  }
  if (call.summaryEmailStatus === 'sent' || call.summaryEmailStatus === 'skipped') {
    logSummaryEmailDecision(call.summaryEmailStatus === 'sent' ? 'already-sent' : 'already-skipped', { number, callId });
    return { sent: false, reason: call.summaryEmailStatus };
  }
  const to = customerSummaryEmail(customer);
  if (!to) {
    logSummaryEmailDecision('skipped-no-address', { number, callId });
    await updateCustomer(number, current => {
      const match = (current.calls || []).find(entry => callStableId(entry) === callId || (entry && entry.id && String(entry.id) === String(callId)));
      if (match) match.summaryEmailStatus = 'skipped';
      return current;
    });
    return { sent: false, reason: 'no-email' };
  }
  if (!brevoApiKey()) {
    logSummaryEmailDecision('skipped-no-key', { number, callId, to });
    return { sent: false, reason: 'missing-key' };
  }
  const hasSummary = call.summary && call.summary !== '(no summary)';
  const hasRecording = Boolean(recordingSidFromCall(call));
  if (!hasSummary && !(call.transferred && hasRecording)) {
    logSummaryEmailDecision('waiting-for-summary', { number, callId });
    return { sent: false, reason: 'waiting-for-summary' };
  }
  if (!hasRecording && !allowWithoutRecording) {
    logSummaryEmailDecision('waiting-for-recording', { number, callId, to });
    return { sent: false, reason: 'waiting-for-recording' };
  }
  let attachment = null;
  let attachmentIncluded = false;
  const recordingSid = recordingSidFromCall(call);
  if (recordingSid) {
    try {
      const downloaded = await downloadTwilioRecordingMp3(recordingSid);
      if (downloaded && downloaded.buffer && downloaded.buffer.length && downloaded.buffer.length <= SUMMARY_EMAIL_MAX_ATTACHMENT_BYTES) {
        attachment = {
          name: `call-recording-${recordingSid}.mp3`,
          content: downloaded.buffer.toString('base64')
        };
        attachmentIncluded = true;
      }
    } catch (err) {
      console.error('Summary email recording download failed', recordingSid, err.message || err);
    }
  }
  const message = buildCallSummaryEmail({ customer, call, attachmentIncluded });
  logSummaryEmailDecision('sending', { number, callId, to, attached: attachmentIncluded });
  try {
    await sendBrevoEmail({
      to,
      subject: message.subject,
      text: message.text,
      html: message.html,
      attachment
    });
    await updateCustomer(number, current => {
      const match = (current.calls || []).find(entry => callStableId(entry) === callId || (entry && entry.id && String(entry.id) === String(callId)));
      if (match) match.summaryEmailStatus = 'sent';
      return current;
    });
    const timerKey = summaryEmailTimerKey(number, callId);
    if (SUMMARY_EMAIL_TIMERS.has(timerKey)) {
      clearTimeout(SUMMARY_EMAIL_TIMERS.get(timerKey));
      SUMMARY_EMAIL_TIMERS.delete(timerKey);
    }
    console.log('Sent call summary email', { number, callId, to, attached: attachmentIncluded });
    return { sent: true, attached: attachmentIncluded };
  } catch (err) {
    console.error('Summary email send failed', number, err.message || err);
    return { sent: false, reason: 'send-failed' };
  }
}
async function queueCallSummaryEmail(number, call) {
  try {
    if (!call) {
      logSummaryEmailDecision('missing-call', { number: number || '', callId: '' });
      return;
    }
    const callId = callStableId(call) || call.id;
    if (!callId) {
      logSummaryEmailDecision('missing-call', { number: number || '', callId: '' });
      return;
    }
    logSummaryEmailDecision('queued', { number, callId });
    scheduleSummaryEmailFallback(number, callId);
    await sendPendingCallSummaryEmail(number, callId, { allowWithoutRecording: false });
  } catch (err) {
    console.error('Summary email queue failed', number, err.message || err);
  }
}
async function flushPendingSummaryEmails(number, { allowWithoutRecording = false } = {}) {
  const customer = (await loadCustomer(number)) || {};
  for (const call of Array.isArray(customer.calls) ? customer.calls : []) {
    if (call && call.summaryEmailStatus === 'pending') {
      await sendPendingCallSummaryEmail(number, callStableId(call) || call.id, { allowWithoutRecording });
    }
  }
}
async function resumePendingSummaryEmails() {
  const customers = await loadCustomers();
  let resumed = 0;
  for (const [number, data] of Object.entries(customers || {})) {
    for (const call of Array.isArray(data && data.calls) ? data.calls : []) {
      if (!call || call.summaryEmailStatus !== 'pending') continue;
      const callId = callStableId(call) || call.id;
      if (!callId) continue;
      const ageMs = Date.now() - (Date.parse(call.timeIso || '') || 0);
      const allowWithoutRecording = Boolean(recordingSidFromCall(call)) || ageMs >= SUMMARY_EMAIL_FALLBACK_MS;
      if (!allowWithoutRecording) scheduleSummaryEmailFallback(number, callId);
      await sendPendingCallSummaryEmail(number, callId, { allowWithoutRecording });
      resumed += 1;
    }
  }
  if (resumed) console.log('Resumed pending summary emails', resumed);
  return resumed;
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
      .hint{color:#4b5563;font-size:0.9rem;margin:-8px 0 16px;}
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
    const { number, prompt, summary_mobile, summary_email, transfer_number, email, password, business_name, website, business_email } = body;
    if (!number) { res.writeHead(400); return res.end('missing number'); }
    const canonical = canonicalCustomerNumber(number);
    if (!canonical) { res.writeHead(400); return res.end('missing number'); }
    const hasWebsite = Object.prototype.hasOwnProperty.call(body, 'website');
    const hasSummaryEmail = Object.prototype.hasOwnProperty.call(body, 'summary_email');
    const hasBusinessEmailAlias = Object.prototype.hasOwnProperty.call(body, 'business_email');
    let normalizedWebsite = '';
    if (hasWebsite) {
      const websiteResult = normalizeWebsiteUrl(website);
      if (!websiteResult.ok) { res.writeHead(400); return res.end('invalid website'); }
      normalizedWebsite = websiteResult.url;
    }
    let normalizedSummaryEmail = '';
    if (hasSummaryEmail || hasBusinessEmailAlias) {
      normalizedSummaryEmail = normalizeSummaryEmail(hasSummaryEmail ? summary_email : business_email);
      if (normalizedSummaryEmail == null) { res.writeHead(400); return res.end('invalid summary email'); }
    }
    let shouldRefreshWebsite = false;
    try {
      await updateCustomer(canonical, existing => {
        const next = {
          ...existing,
          prompt: prompt || DEFAULT_PROMPT,
          summary_mobile: canonicalCustomerNumber(summary_mobile) || summary_mobile || DEFAULT_SUMMARY_MOBILE,
          summary_email: (hasSummaryEmail || hasBusinessEmailAlias) ? normalizedSummaryEmail : (existing.summary_email || existing.business_email || ''),
          transfer_number: canonicalCustomerNumber(transfer_number) || transfer_number || TRANSFER_NUMBER,
          business_name: business_name || '',
          calls: existing.calls || []
        };
        if (hasWebsite) {
          next.website = normalizedWebsite;
          if (!normalizedWebsite) {
            next.website_summary = '';
            next.website_fetched_at = '';
          } else {
            shouldRefreshWebsite = true;
          }
        }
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
    if (shouldRefreshWebsite) queueWebsiteRefresh(canonical);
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
      const callerNumber = extractCallerNumber(event);
      const customer = (await loadCustomer(cleanNumber)) || {};
      const prompt = buildCustomerInstructions(customer);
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
        transferred: false,
        callerNumber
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
            const missed = await savePortalCall(cleanNumber, MISSED_CALL_SUMMARY, {
              transcript: fullTranscript,
              timeIso,
              caller: callState.callerNumber,
              transferred: callState.transferred,
              summaryEmailPending: callState.transferred
            });
            if (callState.transferred) {
              queueCallSummaryEmail(cleanNumber, missed).catch(err => console.error('Summary email failed', err.message || err));
            }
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
          const saved = await savePortalCall(cleanNumber, portalSummary, {
            transcript: fullTranscript,
            timeIso,
            caller: callState.callerNumber,
            transferred: callState.transferred,
            summaryEmailPending: true
          });
          queueCallSummaryEmail(cleanNumber, saved).catch(err => console.error('Summary email failed', err.message || err));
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
            callStartMs,
            caller: extractE164(call.from) || call.from || ''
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
    const summaryEmailValue = customerSummaryEmail(c);
    const summaryEmailHint = summaryEmailPlaceholder(c, user.role === 'admin' ? session.email : '');
    const content = `<h1>Settings</h1><div class="card">${summaryEmailNoticeHtml(url.searchParams)}<form method="POST" action="/settings">
      <label>Phone number</label><input name="number" value="${escapeHtml(num)}" ${user.role!=='admin'?'readonly':''}>
      <label>Summary SMS mobile</label><input name="summary_mobile" value="${escapeHtml(c.summary_mobile||'')}">
      <label>Transfer number</label><input name="transfer_number" value="${escapeHtml(c.transfer_number||'')}">
      <label>Email for call summaries</label><input name="summary_email" type="email" value="${escapeHtml(summaryEmailValue)}" placeholder="${escapeHtml(summaryEmailValue ? '' : summaryEmailHint)}">
      <p class="hint">Optional. After each handled call, the summary is emailed here. Leave blank to skip email. This is separate from the login email.</p>
      <button>Save settings</button></form></div>`;
    res.writeHead(200, {'Content-Type':'text/html'});
    return res.end(layout('Settings', content, session.email, user));
  }

  if (path === '/settings' && req.method === 'POST') {
    let body = {};
    const raw = await new Promise(r => { let b=''; req.on('data',c=>b+=c); req.on('end',()=>r(b)); });
    raw.split('&').forEach(p => { const [k,v]=p.split('='); body[decodeURIComponent(k)]=decodeURIComponent(v||''); });
    const num = canonicalCustomerNumber(body.number);
    let emailInvalid = false;
    if (num) {
      if (user.role !== 'admin' && !numbersMatch(user.number, num)) {
        res.writeHead(403); return res.end('Forbidden');
      }
      const hasSummaryEmail = Object.prototype.hasOwnProperty.call(body, 'summary_email');
      const normalizedSummaryEmail = hasSummaryEmail ? normalizeSummaryEmail(body.summary_email) : '';
      if (hasSummaryEmail && normalizedSummaryEmail == null) emailInvalid = true;
      await updateCustomer(num, customer => {
        customer.summary_mobile = canonicalCustomerNumber(body.summary_mobile) || body.summary_mobile || '';
        customer.transfer_number = canonicalCustomerNumber(body.transfer_number) || body.transfer_number || '';
        if (hasSummaryEmail && normalizedSummaryEmail != null) customer.summary_email = normalizedSummaryEmail;
        if (!customer.calls) customer.calls = [];
        return customer;
      });
    }
    res.writeHead(302, {Location: emailInvalid ? '/settings?email_invalid=1' : '/settings'});
    return res.end();
  }

  if (path === '/profile' && req.method === 'GET') {
    const num = canonicalCustomerNumber(user.role === 'admin' ? '+14642498042' : (user.number || Object.keys(data)[0] || ''));
    const c = (findCustomerEntry(data, num) || {}).data || {};
    const content = `<h1>Business profile</h1><div class="card">${websiteNoticeHtml(url.searchParams)}<form method="POST" action="/profile">
      <label>Business name</label><input name="business_name" value="${escapeHtml(c.business_name||'')}">
      <label>Website</label><input name="website" value="${escapeHtml(c.website||'')}" placeholder="https://example.com">
      <p class="hint">The AI reads this website to learn about the business.</p>
      <label>Greeting / Instructions for AI</label><textarea name="prompt" rows="8">${escapeHtml(c.prompt||DEFAULT_PROMPT)}</textarea>
      <button>Save profile</button></form>
      ${c.website ? `<form method="POST" action="/refresh-website" style="margin-top:16px;"><button type="submit">Refresh from website</button></form>` : ''}
      ${websiteKnowledgeHtml(c)}</div>`;
    res.writeHead(200, {'Content-Type':'text/html'});
    return res.end(layout('Profile', content, session.email, user));
  }

  if (path === '/profile' && req.method === 'POST') {
    const body = parseForm(await readRawBody(req));
    const num = canonicalCustomerNumber(user.role === 'admin' ? '+14642498042' : (user.number || Object.keys(data)[0]));
    let redirect = '/profile';
    if (num) {
      const hasWebsite = Object.prototype.hasOwnProperty.call(body, 'website');
      let shouldRefresh = false;
      let websiteInvalid = false;
      await updateCustomer(num, async customer => {
        customer.business_name = body.business_name || '';
        customer.prompt = body.prompt || DEFAULT_PROMPT;
        if (hasWebsite) {
          const applied = await applyWebsiteField(customer, body.website);
          if (!applied.ok) websiteInvalid = true;
          else shouldRefresh = applied.refresh;
        }
        if (!customer.calls) customer.calls = [];
        return customer;
      });
      if (websiteInvalid) redirect = '/profile?website_invalid=1';
      else if (shouldRefresh) {
        const refreshed = await refreshCustomerWebsiteKnowledge(num);
        redirect = refreshed.ok ? '/profile?website_saved=1' : '/profile?website_error=1';
      }
    }
    res.writeHead(302, {Location: redirect});
    return res.end();
  }

  if (path === '/refresh-website' && req.method === 'POST') {
    const body = parseForm(await readRawBody(req));
    let num = '';
    let redirectBase = '/profile';
    if (user.role === 'admin' && body.number) {
      num = canonicalCustomerNumber(body.number);
      redirectBase = `/view?number=${encodeURIComponent(num)}#profile`;
    } else {
      num = canonicalCustomerNumber(user.role === 'admin' ? '+14642498042' : (user.number || Object.keys(data)[0]));
    }
    if (!num) {
      res.writeHead(302, { Location: redirectBase });
      return res.end();
    }
    if (user.role !== 'admin' && !numbersMatch(user.number, num)) {
      res.writeHead(403); return res.end('Forbidden');
    }
    const refreshed = await refreshCustomerWebsiteKnowledge(num);
    const suffix = refreshed.ok ? 'website_saved=1' : 'website_error=1';
    const hashIndex = redirectBase.indexOf('#');
    const pathAndQuery = hashIndex >= 0 ? redirectBase.slice(0, hashIndex) : redirectBase;
    const hash = hashIndex >= 0 ? redirectBase.slice(hashIndex) : '';
    res.writeHead(302, { Location: `${pathAndQuery}${pathAndQuery.includes('?') ? '&' : '?'}${suffix}${hash}` });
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
      <div class="card" id="settings"><h2>Settings</h2>
        ${summaryEmailNoticeHtml(url.searchParams)}
        <form method="POST" action="/view-settings">
          <input type="hidden" name="number" value="${escapeHtml(num)}">
          <label>Summary mobile</label><input name="summary_mobile" value="${escapeHtml(c.summary_mobile||'')}">
          <label>Transfer number</label><input name="transfer_number" value="${escapeHtml(c.transfer_number||'')}">
          <label>Email for call summaries</label><input name="summary_email" type="email" value="${escapeHtml(customerSummaryEmail(c))}" placeholder="${escapeHtml(customerSummaryEmail(c) ? '' : summaryEmailPlaceholder(c, ''))}">
          <p class="hint">Optional. After each handled call, the summary is emailed here. Leave blank to skip email. This is separate from the login email.</p>
          <button>Save settings</button>
        </form>
      </div>
      <div class="card" id="profile"><h2>Profile</h2>
        ${websiteNoticeHtml(url.searchParams)}
        <form method="POST" action="/view-profile">
          <input type="hidden" name="number" value="${escapeHtml(num)}">
          <label>Business name</label><input name="business_name" value="${escapeHtml(c.business_name||'')}">
          <label>Website</label><input name="website" value="${escapeHtml(c.website||'')}" placeholder="https://example.com">
          <p class="hint">The AI reads this website to learn about the business.</p>
          <label>AI Prompt / Greeting</label><textarea name="prompt" rows="6">${escapeHtml(c.prompt||'')}</textarea>
          <button>Save profile</button>
        </form>
        ${c.website ? `<form method="POST" action="/refresh-website" style="margin-top:16px;">
          <input type="hidden" name="number" value="${escapeHtml(num)}">
          <button type="submit">Refresh from website</button>
        </form>` : ''}
        ${websiteKnowledgeHtml(c)}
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
    let emailInvalid = false;
    if (num) {
      const hasSummaryEmail = Object.prototype.hasOwnProperty.call(body, 'summary_email');
      const normalizedSummaryEmail = hasSummaryEmail ? normalizeSummaryEmail(body.summary_email) : '';
      if (hasSummaryEmail && normalizedSummaryEmail == null) emailInvalid = true;
      await updateCustomer(num, customer => {
        customer.summary_mobile = canonicalCustomerNumber(body.summary_mobile) || body.summary_mobile || '';
        customer.transfer_number = canonicalCustomerNumber(body.transfer_number) || body.transfer_number || '';
        if (hasSummaryEmail && normalizedSummaryEmail != null) customer.summary_email = normalizedSummaryEmail;
        if (!customer.calls) customer.calls = [];
        return customer;
      });
    }
    res.writeHead(302, { Location: `/view?number=${encodeURIComponent(num)}${emailInvalid ? '&email_invalid=1' : ''}#settings` });
    return res.end();
  }

  if (path === '/view-profile' && req.method === 'POST' && session) {
    if (user.role !== 'admin') { res.writeHead(403); return res.end('Forbidden'); }
    const body = parseForm(await readRawBody(req));
    const num = canonicalCustomerNumber(body.number);
    let redirect = '/view?number=' + encodeURIComponent(num);
    if (num) {
      const hasWebsite = Object.prototype.hasOwnProperty.call(body, 'website');
      let shouldRefresh = false;
      let websiteInvalid = false;
      await updateCustomer(num, async customer => {
        customer.business_name = body.business_name || '';
        customer.prompt = body.prompt || '';
        if (hasWebsite) {
          const applied = await applyWebsiteField(customer, body.website);
          if (!applied.ok) websiteInvalid = true;
          else shouldRefresh = applied.refresh;
        }
        if (!customer.calls) customer.calls = [];
        return customer;
      });
      if (websiteInvalid) redirect += '&website_invalid=1';
      else if (shouldRefresh) {
        const refreshed = await refreshCustomerWebsiteKnowledge(num);
        redirect += refreshed.ok ? '&website_saved=1' : '&website_error=1';
      }
    }
    redirect += '#profile';
    res.writeHead(302, { Location: redirect });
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
      server.listen(PORT, () => {
        console.log(`Professional portal on port ${PORT}`);
        resumePendingSummaryEmails().catch(err => console.error('Pending summary email resume failed', err.message || err));
      });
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
  resetCheckoutRateLimitForTests,
  normalizeWebsiteUrl,
  normalizeSummaryEmail,
  customerSummaryEmail,
  buildCallSummaryEmail,
  sendPendingCallSummaryEmail,
  queueCallSummaryEmail,
  flushPendingSummaryEmails,
  resumePendingSummaryEmails,
  extractCallerNumber,
  setBrevoFetchForTests,
  setRecordingDownloadForTests,
  clearSummaryEmailTimersForTests,
  SUMMARY_EMAIL_MAX_ATTACHMENT_BYTES,
  isPrivateIp,
  hostnameLooksPrivate,
  assertPublicHttpUrl,
  htmlToText,
  pickInternalWebsitePages,
  buildCustomerInstructions,
  refreshCustomerWebsiteKnowledge,
  collectWebsiteText,
  setWebsiteFetchForTests,
  setWebsiteLookupForTests,
  setWebsiteSummarizerForTests,
  waitForWebsiteRefreshForTests,
  WEBSITE_FETCH_ERROR,
  WEBSITE_SUMMARY_MAX_CHARS
};
