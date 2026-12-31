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

const CALLS_FILE = path.join('/tmp', 'calls.json');
const PROMPTS_FILE = path.join('/tmp', 'prompts.json');

function loadCalls() {
  try { return JSON.parse(fs.readFileSync(CALLS_FILE, 'utf8')); } catch { return []; }
}
function saveCall(call) {
  const calls = loadCalls();
  calls.unshift(call);
  if (calls.length > 100) calls.length = 100;
  fs.writeFileSync(CALLS_FILE, JSON.stringify(calls, null, 2));
}

function loadPrompts() {
  try { return JSON.parse(fs.readFileSync(PROMPTS_FILE, 'utf8')); } catch { return {}; }
}
function savePrompt(number, prompt) {
  const prompts = loadPrompts();
  prompts[number] = prompt;
  fs.writeFileSync(PROMPTS_FILE, JSON.stringify(prompts, null, 2));
}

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

function sendSms(to, body) {
  if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN) return;
  const auth = Buffer.from(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`).toString('base64');
  const postData = `To=${encodeURIComponent(to)}&From=${encodeURIComponent(TWILIO_FROM_NUMBER)}&Body=${encodeURIComponent(body)}`;
  const req = https.request({
    hostname: 'api.twilio.com',
    path: `/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Messages.json`,
    method: 'POST',
    headers: {
      'Authorization': `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Length': Buffer.byteLength(postData)
    }
  }, res => console.log('SMS status:', res.statusCode));
  req.on('error', e => console.error('SMS error:', e));
  req.write(postData);
  req.end();
}

function transferCall(callId) {
  const data = JSON.stringify({ target_uri: `tel:${TRANSFER_NUMBER}` });
  const req = https.request({
    hostname: 'api.grok.com',
    path: `/v1/realtime/calls/${callId}/refer`,
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${XAI_API_KEY}`,
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(data)
    }
  }, res => console.log('Transfer status:', res.statusCode));
  req.on('error', e => console.error('Transfer error:', e));
  req.write(data);
  req.end();
}

const server = http.createServer((req, res) => {
  // Portal
  if (req.url === '/' || req.url === '/portal') {
    const calls = loadCalls();
    const html = `<!DOCTYPE html><html><head><title>CDS Portal</title>
      <style>body{font-family:system-ui;margin:40px;background:#f8f9fa;}h1{color:#1a365d;}.call{background:white;padding:16px;margin:12px 0;border-radius:8px;}</style>
      </head><body><h1>CDS Call Services</h1><p>Recent calls</p>
      ${calls.length===0?'<p>No calls yet.</p>':calls.map(c=>`<div class="call"><div>${c.time}</div><div style="white-space:pre-wrap;margin-top:8px;">${c.summary||'No summary'}</div></div>`).join('')}
      </body></html>`;
    res.writeHead(200, {'Content-Type':'text/html'});
    return res.end(html);
  }

  // Set prompt for a number (called by the bot during onboarding)
  if (req.method === 'POST' && req.url === '/set-prompt') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      try {
        const { number, prompt } = JSON.parse(body);
        if (number && prompt) {
          savePrompt(number, prompt);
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
    });
    return;
  }

  // Webhook from Grok
  if (req.method === 'POST' && req.url === '/webhook') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const event = JSON.parse(body);
        if (event.type === 'realtime.call.incoming') {
          const callId = event.data.call_id;
          // Try multiple places for the called number
          let calledNumber = event.data.to || event.data.phone_number || '';
          if (!calledNumber && event.data.sip_headers) {
            const toHeader = event.data.sip_headers.find(h => h.name === 'To' || h.name === 'to');
            if (toHeader) calledNumber = toHeader.value || '';
          }
          // Extract just +digits
          const match = (calledNumber || '').match(/\+\d+/);
          const cleanNumber = match ? match[0] : calledNumber;
          console.log('Incoming call:', callId, 'raw:', calledNumber, 'clean:', cleanNumber);
          console.log('Full event data:', JSON.stringify(event.data).slice(0, 500));

          const prompts = loadPrompts();
          const prompt = prompts[cleanNumber] || prompts[calledNumber] || DEFAULT_PROMPT;

          let transcript = '';
          let smsSent = false;
          let transferred = false;

          const ws = new WebSocket(`wss://api.grok.com/v1/realtime?call_id=${callId}`, {
            headers: { Authorization: `Bearer ${XAI_API_KEY}` }
          });

          ws.on('open', () => {
            ws.send(JSON.stringify({
              type: 'session.update',
              session: {
                voice: 'eve',
                instructions: prompt,
                turn_detection: { type: 'server_vad' }
              }
            }));
            ws.send(JSON.stringify({ type: 'response.create' }));
            console.log('Session started with', prompts[calledNumber] ? 'custom' : 'default', 'prompt');
          });

          ws.on('message', (data) => {
            const msg = JSON.parse(data);
            if (msg.transcript) transcript += msg.transcript + ' ';

            if (!smsSent && transcript.includes('SUMMARY_READY')) {
              smsSent = true;
              const summary = transcript.replace(/SUMMARY_READY/g, '').replace(/TRANSFER_NOW/g, '').trim();
              sendSms(YOUR_MOBILE_NUMBER, `CDS Call Summary:\n${summary}`);
              saveCall({ time: new Date().toLocaleString(), summary, callId, number: calledNumber });
              console.log('SMS + log saved');
            }

            if (!transferred && transcript.includes('TRANSFER_NOW')) {
              transferred = true;
              transferCall(callId);
            }
          });

          ws.on('error', err => console.error('WS error:', err));
        }
      } catch (e) { console.error(e); }
      res.writeHead(200);
      res.end('ok');
    });
    return;
  }

  res.writeHead(404);
  res.end();
});

server.listen(PORT, () => console.log(`Server running on port ${PORT}`));
