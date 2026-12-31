const http = require('http');
const WebSocket = require('ws');
const https = require('https');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const XAI_API_KEY = process.env.XAI_API_KEY;
const TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID;
const TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN;
const TWILIO_FROM_NUMBER = process.env.TWILIO_FROM_NUMBER || '+14642498042';
const YOUR_MOBILE_NUMBER = process.env.YOUR_MOBILE_NUMBER;
const TRANSFER_NUMBER = process.env.TRANSFER_NUMBER || YOUR_MOBILE_NUMBER;
const BREVO_API_KEY = process.env.BREVO_API_KEY;
const XAI_SUMMARY_MODEL = process.env.XAI_SUMMARY_MODEL || 'grok-4.7';
const CONFIG_PATH = process.env.CONFIG_PATH || path.join('/tmp', 'number-config.json');
const LEGACY_PROMPTS_FILE = path.join('/tmp', 'prompts.json');
const CALLS_FILE = path.join('/tmp', 'calls.json');
const SMS_MAX_CHARS = 300;

const DEFAULT_PROMPT = `You are a professional AI receptionist for CDS Call Services.

Opening (always say this first):
"Hi, you've reached CDS Call Services. This is an AI receptionist and this call is recorded. How can I help you today?"

Your job:
1. Listen and understand the reason for the call.
2. Collect exactly these three things:
   - The caller's full name
   - The best callback phone number
   - A clear, short reason for the call
3. Read all three back clearly and ask: "Does that sound right?"
4. If they confirm, say: "Thank you. I've taken your message and someone will get back to you shortly. Have a good day."
5. Then say the single word SUMMARY_READY

Transfer rules:
- If the caller asks to speak to a person, the owner, or says it is urgent, say: "I'll transfer you now. One moment."
- Then say the single word TRANSFER_NOW

Rules:
- Be warm, calm, and concise.
- Ask one question at a time.
- Never quote prices.
- Never claim to be human.
`;

const activeCalls = new Map();
let numberConfigs = {};

function log(...args) {
  console.log(...args);
}

function normalizePhone(value) {
  if (value == null) return '';
  const str = String(value).trim();
  if (!str) return '';
  const plusMatch = str.match(/\+\d{7,15}/);
  if (plusMatch) return plusMatch[0];
  const sipUser = str.match(/(?:sip:|tel:)?(\d{8,15})@/i) || str.match(/^(?:sip:|tel:)?(\d{8,15})$/i);
  if (sipUser) return `+${sipUser[1]}`;
  const digits = str.replace(/[^\d]/g, '');
  if (digits.length >= 8 && digits.length <= 15) return `+${digits}`;
  return '';
}

function headerValue(headers, name) {
  if (!Array.isArray(headers)) return '';
  const found = headers.find(h => h && String(h.name || '').toLowerCase() === name.toLowerCase());
  return found && found.value ? String(found.value) : '';
}

function extractCallParties(data) {
  const sipHeaders = (data && data.sip_headers) || [];
  const rawTo = headerValue(sipHeaders, 'To') || (data && (data.to || data.phone_number)) || '';
  const rawFrom = headerValue(sipHeaders, 'From') || (data && (data.from || data.caller)) || '';
  return {
    rawTo,
    rawFrom,
    calledNumber: normalizePhone(rawTo),
    callerNumber: normalizePhone(rawFrom)
  };
}

function asConfig(value) {
  if (!value) return null;
  if (typeof value === 'string') return { prompt: value, summary_mobile: '', summary_email: '' };
  if (typeof value === 'object') {
    return {
      prompt: value.prompt || '',
      summary_mobile: value.summary_mobile || '',
      summary_email: value.summary_email || ''
    };
  }
  return null;
}

function readJsonFile(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJsonFile(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function mergeConfigs(target, source) {
  if (!source || typeof source !== 'object') return target;
  for (const [rawKey, rawVal] of Object.entries(source)) {
    const key = normalizePhone(rawKey) || rawKey;
    const incoming = asConfig(rawVal);
    if (!incoming) continue;
    const existing = asConfig(target[key]) || { prompt: '', summary_mobile: '', summary_email: '' };
    target[key] = {
      prompt: incoming.prompt || existing.prompt,
      summary_mobile: incoming.summary_mobile || existing.summary_mobile,
      summary_email: incoming.summary_email || existing.summary_email
    };
  }
  return target;
}

function loadNumberConfigs() {
  const loaded = {};
  if (process.env.NUMBER_CONFIGS) {
    try {
      mergeConfigs(loaded, JSON.parse(process.env.NUMBER_CONFIGS));
      log('Loaded NUMBER_CONFIGS env for', Object.keys(loaded).length, 'number(s)');
    } catch (e) {
      console.error('NUMBER_CONFIGS env is not valid JSON:', e.message);
    }
  }
  mergeConfigs(loaded, readJsonFile(LEGACY_PROMPTS_FILE, {}));
  mergeConfigs(loaded, readJsonFile(CONFIG_PATH, {}));
  numberConfigs = loaded;
  return numberConfigs;
}

function persistNumberConfigs() {
  try {
    writeJsonFile(CONFIG_PATH, numberConfigs);
    writeJsonFile(LEGACY_PROMPTS_FILE, numberConfigs);
  } catch (e) {
    console.error('Failed to persist number config:', e.message);
  }
}

function getNumberConfig(number) {
  const key = normalizePhone(number) || number;
  return asConfig(numberConfigs[key]) || asConfig(numberConfigs[number]) || null;
}

function saveNumberConfig(number, patch) {
  const key = normalizePhone(number) || number;
  const existing = getNumberConfig(key) || { prompt: '', summary_mobile: '', summary_email: '' };
  numberConfigs[key] = {
    prompt: patch.prompt != null && patch.prompt !== '' ? patch.prompt : existing.prompt,
    summary_mobile: patch.summary_mobile != null ? String(patch.summary_mobile) : existing.summary_mobile,
    summary_email: patch.summary_email != null ? String(patch.summary_email) : existing.summary_email
  };
  persistNumberConfigs();
  return { key, config: numberConfigs[key] };
}

function loadCalls() {
  return readJsonFile(CALLS_FILE, []);
}

function saveCall(call) {
  const calls = loadCalls();
  calls.unshift(call);
  if (calls.length > 100) calls.length = 100;
  try { writeJsonFile(CALLS_FILE, calls); } catch (e) { console.error('Failed to save call log:', e.message); }
}

function businessNameFromPrompt(prompt) {
  if (!prompt) return 'CDS Call Services';
  const match = prompt.match(/receptionist for ([^\n.]+)/i);
  return match ? match[1].trim() : 'CDS Call Services';
}

function clipSms(text) {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
  if (cleaned.length <= SMS_MAX_CHARS) return cleaned;
  return cleaned.slice(0, SMS_MAX_CHARS - 1).trimEnd() + '…';
}

function fallbackSummary({ businessName, calledNumber, callerNumber, transcript }) {
  const snippet = clipSms((transcript || 'No transcript captured.').replace(/SUMMARY_READY|TRANSFER_NOW/g, '').trim());
  return clipSms(
    `CDS Call Summary: ${businessName} ${calledNumber || ''}. Caller ${callerNumber || 'unknown'}. ${snippet}`
  );
}

function httpsJson({ hostname, path: reqPath, method, headers, body }) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const req = https.request({
      hostname,
      path: reqPath,
      method,
      headers: {
        ...headers,
        ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {})
      }
    }, res => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        let parsed = data;
        try { parsed = data ? JSON.parse(data) : {}; } catch { /* keep raw */ }
        resolve({ status: res.statusCode, body: parsed, raw: data });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function sendSmsOnce(to, from, body) {
  if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN) {
    return Promise.resolve({ ok: false, error: 'Twilio credentials missing' });
  }
  if (!to) return Promise.resolve({ ok: false, error: 'No SMS destination' });
  const auth = Buffer.from(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`).toString('base64');
  const postData = `To=${encodeURIComponent(to)}&From=${encodeURIComponent(from)}&Body=${encodeURIComponent(body)}`;
  return httpsJson({
    hostname: 'api.twilio.com',
    path: `/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Messages.json`,
    method: 'POST',
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: postData
  }).then(res => {
    const sid = res.body && res.body.sid;
    if (res.status >= 200 && res.status < 300 && sid) {
      return { ok: true, sid, status: res.status, from };
    }
    const error = (res.body && (res.body.message || res.body.error_message)) || res.raw || `HTTP ${res.status}`;
    return { ok: false, status: res.status, error, from };
  });
}

async function sendSmsWithFallback({ to, body, preferredFrom }) {
  const fromCandidates = [];
  const preferred = normalizePhone(preferredFrom);
  const fallback = normalizePhone(TWILIO_FROM_NUMBER);
  if (preferred) fromCandidates.push(preferred);
  if (fallback && fallback !== preferred) fromCandidates.push(fallback);

  let lastError = 'No from-number available';
  for (const from of fromCandidates) {
    try {
      const result = await sendSmsOnce(to, from, body);
      if (result.ok) {
        log('SMS sent', { to, from, sid: result.sid, length: body.length });
        return result;
      }
      lastError = result.error;
      console.error('SMS error', { to, from, status: result.status, error: result.error });
    } catch (e) {
      lastError = e.message;
      console.error('SMS error', { to, from, error: e.message });
    }
  }
  return { ok: false, error: lastError };
}

async function sendSummaryEmail({ to, subject, text }) {
  if (!BREVO_API_KEY) return { skipped: true };
  if (!to) return { skipped: true };
  try {
    const res = await httpsJson({
      hostname: 'api.brevo.com',
      path: '/v3/smtp/email',
      method: 'POST',
      headers: {
        'api-key': BREVO_API_KEY,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: {
        sender: { name: 'CDS Call Services', email: 'hello@cdscalls.com' },
        to: [{ email: to }],
        subject,
        textContent: text
      }
    });
    if (res.status >= 200 && res.status < 300) {
      log('Summary email sent', { to, status: res.status, messageId: res.body && res.body.messageId });
      return { ok: true };
    }
    console.error('Summary email error', { to, status: res.status, body: res.raw });
    return { ok: false, error: res.raw };
  } catch (e) {
    console.error('Summary email error', { to, error: e.message });
    return { ok: false, error: e.message };
  }
}

function extractChatText(body) {
  if (!body || typeof body !== 'object') return '';
  const choice = body.choices && body.choices[0] && body.choices[0].message && body.choices[0].message.content;
  if (typeof choice === 'string') return choice.trim();
  if (typeof body.output_text === 'string') return body.output_text.trim();
  if (Array.isArray(body.output)) {
    const texts = [];
    for (const item of body.output) {
      if (item && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (part && (part.text || part.output_text)) texts.push(part.text || part.output_text);
        }
      }
    }
    return texts.join(' ').trim();
  }
  return '';
}

async function generateSummary({ businessName, calledNumber, callerNumber, transcript }) {
  const fallback = fallbackSummary({ businessName, calledNumber, callerNumber, transcript });
  if (!XAI_API_KEY) {
    log('Summary generated without xAI key; using fallback');
    return fallback;
  }
  const prompt = [
    'Write a concise phone-call summary SMS for the business owner.',
    'Use at most 300 characters, plain text, no markdown.',
    'Include: business name and number called, caller name if known, callback number, reason/request, urgency and next step.',
    `Business: ${businessName}`,
    `Number called: ${calledNumber || 'unknown'}`,
    `Caller From: ${callerNumber || 'unknown'}`,
    'If the caller gave a different callback number, use that as the callback number.',
    'Transcript:',
    transcript || '(empty transcript)'
  ].join('\n');

  try {
    const res = await httpsJson({
      hostname: 'api.grok.com',
      path: '/v1/chat/completions',
      method: 'POST',
      headers: {
        Authorization: `Bearer ${XAI_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: {
        model: XAI_SUMMARY_MODEL,
        temperature: 0.2,
        messages: [
          { role: 'system', content: 'You write short factual call-summary SMS messages for reception staff.' },
          { role: 'user', content: prompt }
        ]
      }
    });
    const text = extractChatText(res.body);
    if (res.status >= 200 && res.status < 300 && text) {
      return clipSms(text);
    }
    console.error('Summary model error', { status: res.status, body: String(res.raw).slice(0, 300) });
  } catch (e) {
    console.error('Summary model error', e.message);
  }
  return fallback;
}

function transferCall(callId) {
  const data = JSON.stringify({ target_uri: `tel:${TRANSFER_NUMBER}` });
  const req = https.request({
    hostname: 'api.grok.com',
    path: `/v1/realtime/calls/${callId}/refer`,
    method: 'POST',
    headers: {
      Authorization: `Bearer ${XAI_API_KEY}`,
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(data)
    }
  }, res => console.log('Transfer status:', res.statusCode));
  req.on('error', e => console.error('Transfer error:', e));
  req.write(data);
  req.end();
}

function appendTranscript(call, role, text) {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return;
  const last = call.turns[call.turns.length - 1];
  if (last && last.role === role && last.text === cleaned) return;
  call.turns.push({ role, text: cleaned });
}

function collectRealtimeEvent(call, msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'conversation.item.input_audio_transcription.completed' && msg.transcript) {
    appendTranscript(call, 'Caller', msg.transcript);
  } else if (
    (msg.type === 'response.output_audio_transcript.done' || msg.type === 'response.audio_transcript.done') &&
    msg.transcript
  ) {
    appendTranscript(call, 'Receptionist', msg.transcript);
  } else if (msg.transcript && !String(msg.type || '').includes('delta') && !String(msg.type || '').includes('updated')) {
    appendTranscript(call, 'Transcript', msg.transcript);
  }

  const haystack = call.turns.map(t => t.text).join(' ');
  if (!call.transferred && haystack.includes('TRANSFER_NOW')) {
    call.transferred = true;
    log('Transfer requested', call.callId);
    transferCall(call.callId);
  }
}

function formatTranscript(call) {
  if (call.turns.length) {
    return call.turns.map(t => `${t.role}: ${t.text}`).join('\n');
  }
  return '';
}

async function finalizeCall(callId, reason) {
  const call = activeCalls.get(callId);
  if (!call || call.finalized) return;
  call.finalized = true;
  activeCalls.delete(callId);

  const transcript = formatTranscript(call);
  log('Call end', {
    callId,
    reason,
    calledNumber: call.calledNumber,
    callerNumber: call.callerNumber,
    transcriptChars: transcript.length
  });

  const config = getNumberConfig(call.calledNumber);
  log(config ? 'Config found' : 'Config not found', {
    calledNumber: call.calledNumber,
    hasPrompt: !!(config && config.prompt),
    summary_mobile: config && config.summary_mobile ? config.summary_mobile : '',
    summary_email: config && config.summary_email ? config.summary_email : ''
  });

  const summaryMobile = normalizePhone(config && config.summary_mobile) || normalizePhone(YOUR_MOBILE_NUMBER);
  const summaryEmail = (config && config.summary_email) || '';
  const businessName = businessNameFromPrompt((config && config.prompt) || DEFAULT_PROMPT);
  const summary = await generateSummary({
    businessName,
    calledNumber: call.calledNumber,
    callerNumber: call.callerNumber,
    transcript
  });
  log('Summary length', summary.length);

  saveCall({
    time: new Date().toISOString(),
    summary,
    callId,
    number: call.calledNumber,
    from: call.callerNumber
  });

  if (summaryMobile) {
    await sendSmsWithFallback({
      to: summaryMobile,
      body: summary,
      preferredFrom: call.calledNumber
    });
  } else {
    console.error('No summary_mobile or YOUR_MOBILE_NUMBER; SMS skipped', { callId, calledNumber: call.calledNumber });
  }

  if (summaryEmail) {
    await sendSummaryEmail({
      to: summaryEmail,
      subject: `CDS Call Summary: ${businessName} ${call.calledNumber || ''}`.trim(),
      text: `${summary}\n\nCaller: ${call.callerNumber || 'unknown'}\nCalled: ${call.calledNumber || 'unknown'}\n\nTranscript:\n${transcript || '(none)'}`
    });
  }
}

function handleIncomingCall(event) {
  const data = event.data || {};
  const callId = data.call_id;
  const parties = extractCallParties(data);
  log('Incoming call', {
    callId,
    rawTo: parties.rawTo,
    rawFrom: parties.rawFrom,
    calledNumber: parties.calledNumber,
    callerNumber: parties.callerNumber
  });

  const config = getNumberConfig(parties.calledNumber);
  const prompt = (config && config.prompt) || DEFAULT_PROMPT;
  log(config ? 'Config found' : 'Config not found', {
    calledNumber: parties.calledNumber,
    usingCustomPrompt: !!(config && config.prompt)
  });

  const call = {
    callId,
    calledNumber: parties.calledNumber,
    callerNumber: parties.callerNumber,
    turns: [],
    transferred: false,
    finalized: false
  };
  activeCalls.set(callId, call);

  const ws = new WebSocket(`wss://api.grok.com/v1/realtime?call_id=${callId}`, {
    headers: { Authorization: `Bearer ${XAI_API_KEY}` }
  });
  call.ws = ws;

  ws.on('open', () => {
    ws.send(JSON.stringify({
      type: 'session.update',
      session: {
        voice: 'eve',
        instructions: prompt,
        turn_detection: { type: 'server_vad' },
        audio: {
          input: {
            transcription: { model: 'grok-transcribe' }
          }
        }
      }
    }));
    ws.send(JSON.stringify({ type: 'response.create' }));
    log('Session started with', config && config.prompt ? 'custom' : 'default', 'prompt', callId);
  });

  ws.on('message', raw => {
    try {
      const msg = JSON.parse(raw);
      collectRealtimeEvent(call, msg);
    } catch (e) {
      console.error('WS message parse error:', e.message);
    }
  });

  ws.on('close', () => {
    finalizeCall(callId, 'websocket_close').catch(e => console.error('Finalize error:', e));
  });
  ws.on('error', err => console.error('WS error:', err));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  if (req.url === '/' || req.url === '/portal') {
    const calls = loadCalls();
    const html = `<!DOCTYPE html><html><head><title>CDS Portal</title>
      <style>body{font-family:system-ui;margin:40px;background:#f8f9fa;}h1{color:#1a365d;}.call{background:white;padding:16px;margin:12px 0;border-radius:8px;}</style>
      </head><body><h1>CDS Call Services</h1><p>Recent calls</p>
      ${calls.length === 0 ? '<p>No calls yet.</p>' : calls.map(c => `<div class="call"><div>${c.time}</div><div style="white-space:pre-wrap;margin-top:8px;">${escapeHtml(c.summary || 'No summary')}</div></div>`).join('')}
      </body></html>`;
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end(html);
  }

  if (req.method === 'POST' && req.url === '/set-prompt') {
    try {
      const body = await readBody(req);
      const parsed = JSON.parse(body);
      const { number, prompt, summary_mobile, summary_email } = parsed;
      if (number && prompt) {
        const saved = saveNumberConfig(number, { prompt, summary_mobile, summary_email });
        log('Saved number config', {
          number: saved.key,
          hasSummaryMobile: !!saved.config.summary_mobile,
          hasSummaryEmail: !!saved.config.summary_email
        });
        res.writeHead(200);
        res.end('ok');
      } else {
        res.writeHead(400);
        res.end('missing number or prompt');
      }
    } catch (e) {
      res.writeHead(400);
      res.end('bad json');
    }
    return;
  }

  if (req.method === 'POST' && req.url === '/webhook') {
    try {
      const body = await readBody(req);
      const event = JSON.parse(body);
      if (event.type === 'realtime.call.incoming') {
        handleIncomingCall(event);
      } else if (
        event.type === 'realtime.call.ended' ||
        event.type === 'realtime.call.completed' ||
        event.type === 'realtime.call.hangup'
      ) {
        const callId = event.data && event.data.call_id;
        log('Call-end webhook', event.type, callId);
        if (callId) {
          const call = activeCalls.get(callId);
          if (call && call.ws && call.ws.readyState === WebSocket.OPEN) call.ws.close();
          else await finalizeCall(callId, event.type);
        }
      } else {
        log('Ignoring webhook event', event.type);
      }
    } catch (e) {
      console.error(e);
    }
    res.writeHead(200);
    res.end('ok');
    return;
  }

  res.writeHead(404);
  res.end();
});

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function startServer() {
  loadNumberConfigs();
  log('WARNING: Render local disk is ephemeral. Per-number config in', CONFIG_PATH, 'is lost on restart, redeploy, or idle spin-down unless NUMBER_CONFIGS is set or a persistent disk is mounted at CONFIG_PATH.');
  log('Loaded config for', Object.keys(numberConfigs).length, 'number(s)');
  server.listen(PORT, () => log(`Server running on port ${PORT}`));
}

if (require.main === module) {
  startServer();
}

module.exports = {
  normalizePhone,
  extractCallParties,
  asConfig,
  mergeConfigs,
  loadNumberConfigs,
  saveNumberConfig,
  getNumberConfig,
  clipSms,
  fallbackSummary,
  businessNameFromPrompt,
  collectRealtimeEvent,
  formatTranscript,
  sendSmsWithFallback,
  generateSummary,
  finalizeCall,
  handleIncomingCall,
  activeCalls,
  server,
  startServer,
  DEFAULT_PROMPT,
  SMS_MAX_CHARS
};
