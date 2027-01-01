const http = require('http');
const WebSocket = require('ws');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const XAI_API_KEY = process.env.XAI_API_KEY;
const TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID;
const TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN;
const TWILIO_FROM_NUMBER = process.env.TWILIO_FROM_NUMBER || '+14642498042';
const DEFAULT_SUMMARY_MOBILE = process.env.YOUR_MOBILE_NUMBER;
const TRANSFER_NUMBER = process.env.TRANSFER_NUMBER || DEFAULT_SUMMARY_MOBILE;
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'cstratulat71@gmail.com';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'changeme123';

const DATA_FILE = path.join('/tmp', 'customers.json');
const USERS_FILE = path.join('/tmp', 'users.json');
const SESSIONS = new Map();

function loadJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function saveJSON(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

function hash(pw) {
  return crypto.createHash('sha256').update(pw).digest('hex');
}

function loadUsers() {
  const users = loadJSON(USERS_FILE, {});
  if (!users[ADMIN_EMAIL]) {
    users[ADMIN_EMAIL] = { password: hash(ADMIN_PASSWORD), role: 'admin', name: 'Admin' };
    saveJSON(USERS_FILE, users);
  }
  return users;
}
function saveUsers(u) { saveJSON(USERS_FILE, u); }

function createSession(email) {
  const token = crypto.randomBytes(24).toString('hex');
  SESSIONS.set(token, { email, created: Date.now() });
  return token;
}
function getSession(token) {
  const s = SESSIONS.get(token);
  if (!s) return null;
  if (Date.now() - s.created > 7 * 24 * 60 * 60 * 1000) { SESSIONS.delete(token); return null; }
  return s;
}

const DEFAULT_PROMPT = `You are a professional AI receptionist for CDS Call Services.
Opening: "Hi, you've reached CDS Call Services. This is an AI receptionist and this call is recorded. How can I help you today?"
Collect name, callback number, and reason. Confirm. Then say SUMMARY_READY.
If urgent or asks for a person, say you'll transfer then TRANSFER_NOW.
Be warm and concise. Never quote prices. Never claim to be human.`;

function sendSms(to, body) {
  if (!to || !TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN) return;
  const auth = Buffer.from(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`).toString('base64');
  const postData = `To=${encodeURIComponent(to)}&From=${encodeURIComponent(TWILIO_FROM_NUMBER)}&Body=${encodeURIComponent(body)}`;
  const req = https.request({
    hostname: 'api.twilio.com',
    path: `/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Messages.json`,
    method: 'POST',
    headers: { 'Authorization': `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(postData) }
  }, res => console.log('SMS status:', res.statusCode));
  req.on('error', e => console.error('SMS error:', e));
  req.write(postData); req.end();
}

function transferCall(callId, transferTo) {
  const data = JSON.stringify({ target_uri: `tel:${transferTo || TRANSFER_NUMBER}` });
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

const server = http.createServer(async (req, res) => {
  // One-time admin reset (remove after use)
  if (req.url === '/reset-admin' && req.method === 'GET') {
    const users = loadUsers();
    users['cstratulat71@gmail.com'] = { password: hash('changeme123'), role: 'admin', name: 'Admin' };
    saveUsers(users);
    res.writeHead(200, {'Content-Type':'text/html'});
    return res.end('<p>Admin reset. Email: cstratulat71@gmail.com<br>Password: changeme123<br><a href="/login">Go to login</a></p>');
  }

  const url = new URL(req.url, `http://${req.headers.host}`);
  const path = url.pathname;
  const cookie = req.headers.cookie || '';
  const token = (cookie.match(/session=([^;]+)/) || [])[1];
  const session = token ? getSession(token) : null;

  // Login page
  if (path === '/login' && req.method === 'GET') {
    res.writeHead(200, {'Content-Type':'text/html'});
    return res.end(`<!DOCTYPE html><html><head><title>Login — CDS</title>
      <style>body{font-family:system-ui;display:flex;align-items:center;justify-content:center;min-height:100vh;background:#f8f9fb;}
      .box{background:white;padding:40px;border-radius:12px;border:1px solid #e6e8eb;width:360px;}
      input{width:100%;padding:10px;margin:8px 0 16px;border:1px solid #e6e8eb;border-radius:8px;}
      button{width:100%;padding:12px;background:#0A1628;color:white;border:none;border-radius:8px;font-weight:600;cursor:pointer;}</style>
      </head><body><div class="box"><h2 style="color:#0A1628;margin-bottom:20px;">CDS Call Services</h2>
      <form method="POST" action="/login"><label>Email</label><input name="email" type="email" required>
      <label>Password</label><input name="password" type="password" required>
      <button>Log in</button></form></div></body></html>`);
  }

  if (path === '/login' && req.method === 'POST') {
    let body = {};
    if ((req.headers['content-type'] || '').includes('application/json')) {
      body = await parseBody(req);
    } else {
      const raw = await new Promise(r => { let b=''; req.on('data',c=>b+=c); req.on('end',()=>r(b)); });
      raw.split('&').forEach(p => { const [k,v] = p.split('='); body[decodeURIComponent(k)] = decodeURIComponent(v||''); });
    }
    const users = loadUsers();
    const user = users[body.email];
    if (user && user.password === hash(body.password)) {
      const t = createSession(body.email);
      res.writeHead(302, { Location: '/portal', 'Set-Cookie': `session=${t}; Path=/; HttpOnly; Max-Age=604800` });
      return res.end();
    }
    res.writeHead(200, {'Content-Type':'text/html'});
    return res.end('<p>Invalid login. <a href="/login">Try again</a></p>');
  }

  if (path === '/logout') {
    if (token) SESSIONS.delete(token);
    res.writeHead(302, { Location: '/login', 'Set-Cookie': 'session=; Path=/; Max-Age=0' });
    return res.end();
  }

  // Portal (protected)
  if (path === '/portal' || path === '/') {
    if (!session) { res.writeHead(302, {Location:'/login'}); return res.end(); }
    const users = loadUsers();
    const user = users[session.email] || {};
    const data = loadJSON(DATA_FILE, {});
    let calls = [];
    if (user.role === 'admin') {
      calls = Object.entries(data).flatMap(([num, c]) => (c.calls||[]).map(call => ({...call, number:num})));
    } else if (user.number) {
      calls = (data[user.number]?.calls || []).map(c => ({...c, number: user.number}));
    }
    calls = calls.slice(0, 30);
    res.writeHead(200, {'Content-Type':'text/html'});
    return res.end(`<!DOCTYPE html><html><head><title>Portal — CDS</title>
      <style>body{font-family:system-ui;margin:0;background:#f8f9fb;}header{background:white;padding:16px 28px;border-bottom:1px solid #e6e8eb;display:flex;justify-content:space-between;align-items:center;}
      .wrap{max-width:800px;margin:32px auto;padding:0 20px;}.call{background:white;padding:16px;margin:12px 0;border-radius:10px;border:1px solid #e6e8eb;}
      a{color:#0A1628;}</style></head><body>
      <header><strong style="color:#0A1628;">CDS Call Services</strong><span>${session.email} · <a href="/logout">Log out</a></span></header>
      <div class="wrap"><h2>Recent calls</h2>
      ${calls.length===0?'<p>No calls yet.</p>':calls.map(c=>`<div class="call"><div style="color:#666;font-size:0.9rem;">${c.time||''} ${c.number?'— '+c.number:''}</div><div style="white-space:pre-wrap;margin-top:6px;">${c.summary||'No summary'}</div></div>`).join('')}
      </div></body></html>`);
  }

  // Set prompt / customer config (from bot)
  if (path === '/set-prompt' && req.method === 'POST') {
    const body = await parseBody(req);
    const { number, prompt, summary_mobile, summary_email, transfer_number, email, password, business_name } = body;
    if (!number) { res.writeHead(400); return res.end('missing number'); }
    const data = loadJSON(DATA_FILE, {});
    data[number] = {
      prompt: prompt || DEFAULT_PROMPT,
      summary_mobile: summary_mobile || DEFAULT_SUMMARY_MOBILE,
      summary_email: summary_email || '',
      transfer_number: transfer_number || TRANSFER_NUMBER,
      business_name: business_name || '',
      calls: data[number]?.calls || []
    };
    saveJSON(DATA_FILE, data);
    // Create user if email+password provided
    if (email && password) {
      const users = loadUsers();
      users[email] = { password: hash(password), role: 'customer', number, name: business_name || email };
      saveUsers(users);
    }
    console.log('Saved config for', number);
    res.writeHead(200); return res.end('ok');
  }

  // Webhook
  if (path === '/webhook' && req.method === 'POST') {
    const event = await parseBody(req);
    if (event.type === 'realtime.call.incoming') {
      const callId = event.data.call_id;
      let calledNumber = event.data.to || event.data.phone_number || '';
      if (!calledNumber && event.data.sip_headers) {
        const to = event.data.sip_headers.find(h => (h.name||'').toLowerCase() === 'to');
        if (to) calledNumber = to.value || '';
      }
      const match = (calledNumber || '').match(/\+\d+/);
      const cleanNumber = match ? match[0] : calledNumber;
      console.log('Call:', callId, 'clean:', cleanNumber);

      const data = loadJSON(DATA_FILE, {});
      const customer = data[cleanNumber] || {};
      const prompt = customer.prompt || DEFAULT_PROMPT;
      const summaryMobile = customer.summary_mobile || DEFAULT_SUMMARY_MOBILE;
      const transferTo = customer.transfer_number || TRANSFER_NUMBER;

      let transcript = '', smsSent = false, transferred = false;
      const ws = new WebSocket(`wss://api.grok.com/v1/realtime?call_id=${callId}`, { headers: { Authorization: `Bearer ${XAI_API_KEY}` } });
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'session.update', session: { voice: 'eve', instructions: prompt, turn_detection: { type: 'server_vad' } } }));
        ws.send(JSON.stringify({ type: 'response.create' }));
      });
      ws.on('message', dataMsg => {
        const msg = JSON.parse(dataMsg);
        if (msg.transcript) transcript += msg.transcript + ' ';
        if (!smsSent && transcript.includes('SUMMARY_READY')) {
          smsSent = true;
          const summary = transcript.replace(/SUMMARY_READY/g, '').replace(/TRANSFER_NOW/g, '').trim();
          sendSms(summaryMobile, `Call summary (${cleanNumber}):\n${summary}`);
          const d = loadJSON(DATA_FILE, {});
          if (!d[cleanNumber]) d[cleanNumber] = { calls: [] };
          if (!d[cleanNumber].calls) d[cleanNumber].calls = [];
          d[cleanNumber].calls.unshift({ time: new Date().toLocaleString(), summary });
          if (d[cleanNumber].calls.length > 50) d[cleanNumber].calls.length = 50;
          saveJSON(DATA_FILE, d);
          console.log('Summary SMS sent to', summaryMobile);
        }
        if (!transferred && transcript.includes('TRANSFER_NOW')) {
          transferred = true;
          transferCall(callId, transferTo);
        }
      });
      ws.on('error', err => console.error('WS error:', err));
    }
    res.writeHead(200); return res.end('ok');
  }

  res.writeHead(404); res.end();
});

server.listen(PORT, () => console.log(`Server + portal on port ${PORT}`));
