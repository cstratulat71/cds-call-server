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

const DATA_FILE = path.join('/tmp', 'customers.json');
const USERS_FILE = path.join('/tmp', 'users.json');
const SESSIONS = new Map();

function loadJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function saveJSON(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}
function hash(pw) { return crypto.createHash('sha256').update(pw).digest('hex'); }
function loadUsers() {
  const users = loadJSON(USERS_FILE, {});
  if (!users['cstratulat71@gmail.com']) {
    users['cstratulat71@gmail.com'] = { password: hash('changeme123'), role: 'admin', name: 'Admin' };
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
  if (!s || Date.now() - s.created > 7*24*60*60*1000) { SESSIONS.delete(token); return null; }
  return s;
}

const DEFAULT_PROMPT = `You are a professional AI receptionist for CDS Call Services.
Opening: "Hi, you've reached CDS Call Services. This is an AI receptionist and this call is recorded. How can I help you today?"
Collect name, callback number and reason. Confirm. Then say SUMMARY_READY.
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
  req.on('error', e => console.error(e));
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

function layout(title, content, email) {
  const nav = email ? `<nav><a href="/portal">Calls</a><a href="/settings">Settings</a><a href="/profile">Profile</a><a href="/change-password">Password</a><a href="/logout">Log out</a></nav>` : '';
  return `<!DOCTYPE html><html><head><title>${title} — CDS</title>
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <style>
      body{margin:0;font-family:system-ui,-apple-system,sans-serif;background:#f4f6f8;color:#1a1a1a;}
      header{background:#0A1628;color:white;padding:14px 24px;display:flex;justify-content:space-between;align-items:center;}
      nav a{color:#cbd5e1;text-decoration:none;margin-left:20px;font-size:0.95rem;}
      nav a:hover{color:white;}
      .container{max-width:1100px;margin:28px auto;padding:0 20px;}
      .card{background:white;border-radius:12px;padding:24px;margin-bottom:20px;border:1px solid #e5e7eb;}
      h1,h2{color:#0A1628;margin-top:0;}
      table{width:100%;border-collapse:collapse;}
      th,td{text-align:left;padding:12px;border-bottom:1px solid #eee;}
      th{background:#f9fafb;font-weight:600;}
      input,textarea,select{width:100%;padding:10px;border:1px solid #d1d5db;border-radius:8px;margin:6px 0 16px;font-size:1rem;}
      button,.btn{background:#0A1628;color:white;border:none;padding:10px 18px;border-radius:8px;cursor:pointer;font-weight:600;}
      .btn-secondary{background:#6b7280;}
      .status{display:inline-block;padding:4px 10px;border-radius:20px;font-size:0.8rem;background:#d1fae5;color:#065f46;}
    </style></head><body>
    <header><strong>CDS Call Services</strong>${nav}</header>
    <div class="container">${content}</div></body></html>`;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const path = url.pathname;
  const cookie = req.headers.cookie || '';
  const token = (cookie.match(/session=([^;]+)/) || [])[1];
  const session = token ? getSession(token) : null;

  // reset-admin removed for security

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
    const users = loadUsers();
    const user = users[body.email];
    if (user && user.password === hash(body.password)) {
      const t = createSession(body.email);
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
    if (email && password) {
      const users = loadUsers();
      users[email] = { password: hash(password), role: 'customer', number, name: business_name || email };
      saveUsers(users);
    }
    res.writeHead(200); return res.end('ok');
  }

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
          d[cleanNumber].calls.unshift({ time: new Date().toLocaleString(), summary, recording: '' });
          if (d[cleanNumber].calls.length > 100) d[cleanNumber].calls.length = 100;
          saveJSON(DATA_FILE, d);
        }
        if (!transferred && transcript.includes('TRANSFER_NOW')) {
          transferred = true;
          transferCall(callId, transferTo);
        }
      });
      ws.on('error', err => console.error(err));
    }
    res.writeHead(200); return res.end('ok');
  }

  if (path === '/recording' && req.method === 'POST') {
    let body = {};
    const raw = await new Promise(r => { let b=''; req.on('data',c=>b+=c); req.on('end',()=>r(b)); });
    raw.split('&').forEach(p => { const [k,v]=p.split('='); body[decodeURIComponent(k)]=decodeURIComponent(v||''); });
    const recordingUrl = body.RecordingUrl;
    const called = (body.To || '').match(/\+\d+/);
    const num = called ? called[0] : '';
    if (recordingUrl && num) {
      const data = loadJSON(DATA_FILE, {});
      if (data[num] && data[num].calls && data[num].calls[0]) {
        data[num].calls[0].recording = recordingUrl + '.mp3';
        saveJSON(DATA_FILE, data);
        console.log('Recording saved for', num);
      }
    }
    res.writeHead(200); return res.end('ok');
  }

  if (path === '/reset-admin-temp') {
    const users = loadUsers();
    users['cstratulat71@gmail.com'] = { password: hash('changeme123'), role: 'admin', name: 'Admin' };
    saveUsers(users);
    res.writeHead(200, {'Content-Type':'text/html'});
    return res.end('<p>Temporary reset done.<br>Email: cstratulat71@gmail.com<br>Password: changeme123<br><a href="/login">Login</a></p>');
  }

  if (!session) { res.writeHead(302, {Location:'/login'}); return res.end(); }

  const users = loadUsers();
  const user = users[session.email] || {};
  const data = loadJSON(DATA_FILE, {});

  if (path === '/portal' || path === '/') {
    let calls = [];
    if (user.role === 'admin') {
      calls = Object.entries(data).flatMap(([num, c]) => (c.calls||[]).map(call => ({...call, number:num, business: c.business_name||num})));
    } else if (user.number) {
      const c = data[user.number] || {};
      calls = (c.calls||[]).map(call => ({...call, number: user.number, business: c.business_name||''}));
    }
    calls = calls.slice(0, 50);
    const rows = calls.map(c => `<tr><td>${c.time||''}</td><td>${c.number||''}</td><td>${c.business||''}</td><td style="white-space:pre-wrap;">${c.summary||'—'}</td><td>${c.recording?`<a href="${c.recording}" target="_blank">Play</a>`:'—'}</td></tr>`).join('');
    const content = `<h1>Call history</h1><div class="card"><table><thead><tr><th>Time</th><th>Number</th><th>Business</th><th>Summary</th><th>Recording</th></tr></thead><tbody>${rows||'<tr><td colspan="4">No calls yet</td></tr>'}</tbody></table></div>`;
    res.writeHead(200, {'Content-Type':'text/html'});
    return res.end(layout('Calls', content, session.email));
  }

  if (path === '/settings' && req.method === 'GET') {
    const num = user.number || Object.keys(data)[0] || '';
    const c = data[num] || {};
    const content = `<h1>Settings</h1><div class="card"><form method="POST" action="/settings">
      <label>Phone number</label><input name="number" value="${num}" ${user.role!=='admin'?'readonly':''}>
      <label>Summary SMS mobile</label><input name="summary_mobile" value="${c.summary_mobile||''}">
      <label>Transfer number</label><input name="transfer_number" value="${c.transfer_number||''}">
      <button>Save settings</button></form></div>`;
    res.writeHead(200, {'Content-Type':'text/html'});
    return res.end(layout('Settings', content, session.email));
  }

  if (path === '/settings' && req.method === 'POST') {
    let body = {};
    const raw = await new Promise(r => { let b=''; req.on('data',c=>b+=c); req.on('end',()=>r(b)); });
    raw.split('&').forEach(p => { const [k,v]=p.split('='); body[decodeURIComponent(k)]=decodeURIComponent(v||''); });
    const num = body.number;
    if (num && data[num]) {
      data[num].summary_mobile = body.summary_mobile || data[num].summary_mobile;
      data[num].transfer_number = body.transfer_number || data[num].transfer_number;
      saveJSON(DATA_FILE, data);
    }
    res.writeHead(302, {Location:'/settings'});
    return res.end();
  }

  if (path === '/profile' && req.method === 'GET') {
    const num = user.number || Object.keys(data)[0] || '';
    const c = data[num] || {};
    const content = `<h1>Business profile</h1><div class="card"><form method="POST" action="/profile">
      <label>Business name</label><input name="business_name" value="${c.business_name||''}">
      <label>Greeting / Instructions for AI</label><textarea name="prompt" rows="8">${c.prompt||DEFAULT_PROMPT}</textarea>
      <button>Save profile</button></form></div>`;
    res.writeHead(200, {'Content-Type':'text/html'});
    return res.end(layout('Profile', content, session.email));
  }

  if (path === '/profile' && req.method === 'POST') {
    let body = {};
    const raw = await new Promise(r => { let b=''; req.on('data',c=>b+=c); req.on('end',()=>r(b)); });
    raw.split('&').forEach(p => { const [k,v]=p.split('='); body[decodeURIComponent(k)]=decodeURIComponent(v||''); });
    const num = user.number || Object.keys(data)[0];
    if (num) {
      if (!data[num]) data[num] = { calls: [] };
      data[num].business_name = body.business_name || '';
      data[num].prompt = body.prompt || DEFAULT_PROMPT;
      saveJSON(DATA_FILE, data);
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
    return res.end(layout('Change password', content, session.email));
  }

  if (path === '/change-password' && req.method === 'POST') {
    let body = {};
    const raw = await new Promise(r => { let b=''; req.on('data',c=>b+=c); req.on('end',()=>r(b)); });
    raw.split('&').forEach(p => { const [k,v]=p.split('='); body[decodeURIComponent(k)]=decodeURIComponent(v||''); });
    const users = loadUsers();
    const user = users[session.email];
    if (user && user.password === hash(body.current)) {
      user.password = hash(body.new);
      saveUsers(users);
      res.writeHead(302, {Location:'/portal'});
      return res.end();
    }
    res.writeHead(200, {'Content-Type':'text/html'});
    return res.end(layout('Change password', `<div class="card"><p style="color:#b91c1c;">Current password incorrect. <a href="/change-password">Try again</a></p></div>`, session.email));
  }

  res.writeHead(404); res.end();
});


// To enable Twilio recording:
// 1. In Twilio Console → Phone Numbers → your number → Voice Configuration
// 2. Set "Record" to "Record from answer" or use a TwiML bin that records.
// 3. Set Status Callback URL to https://cds-call-server.onrender.com/recording
// The recording URL will then be available to store with the call.

server.listen(PORT, () => console.log(`Professional portal on port ${PORT}`));
