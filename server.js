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

function loadCalls() {
  try {
    return JSON.parse(fs.readFileSync(CALLS_FILE, 'utf8'));
  } catch {
    return [];
  }
}

function saveCall(call) {
  const calls = loadCalls();
  calls.unshift(call);
  if (calls.length > 100) calls.length = 100;
  fs.writeFileSync(CALLS_FILE, JSON.stringify(calls, null, 2));
}

const RECEPTIONIST_PROMPT = `You are a professional AI receptionist for CDS Call Services.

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
  if (req.url === '/' || req.url === '/portal') {
    const calls = loadCalls();
    const html = `
      <!DOCTYPE html>
      <html>
      <head>
        <title>CDS Call Services Portal</title>
        <style>
          body { font-family: system-ui, sans-serif; margin: 40px; background: #f8f9fa; }
          h1 { color: #1a365d; }
          .call { background: white; padding: 16px; margin: 12px 0; border-radius: 8px; box-shadow: 0 1px 3px rgba(0,0,0,0.1); }
          .time { color: #666; font-size: 0.9em; }
          .summary { margin-top: 8px; white-space: pre-wrap; }
        </style>
      </head>
      <body>
        <h1>CDS Call Services</h1>
        <p>Recent calls</p>
        ${calls.length === 0 ? '<p>No calls yet.</p>' : calls.map(c => `
          <div class="call">
            <div class="time">${c.time}</div>
            <div class="summary">${c.summary || 'No summary'}</div>
          </div>
        `).join('')}
      </body>
      </html>
    `;
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end(html);
  }

  if (req.method === 'POST' && req.url === '/webhook') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const event = JSON.parse(body);
        if (event.type === 'realtime.call.incoming') {
          const callId = event.data.call_id;
          console.log('Incoming call:', callId);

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
                instructions: RECEPTIONIST_PROMPT,
                turn_detection: { type: 'server_vad' }
              }
            }));
            ws.send(JSON.stringify({ type: 'response.create' }));
            console.log('Session started');
          });

          ws.on('message', (data) => {
            const msg = JSON.parse(data);
            if (msg.transcript) transcript += msg.transcript + ' ';

            if (!smsSent && transcript.includes('SUMMARY_READY')) {
              smsSent = true;
              const summary = transcript.replace(/SUMMARY_READY/g, '').replace(/TRANSFER_NOW/g, '').trim();
              sendSms(YOUR_MOBILE_NUMBER, `CDS Call Summary:\n${summary}`);
              saveCall({
                time: new Date().toLocaleString(),
                summary: summary,
                callId: callId
              });
              console.log('SMS + portal log saved');
            }

            if (!transferred && transcript.includes('TRANSFER_NOW')) {
              transferred = true;
              console.log('Transferring call...');
              transferCall(callId);
            }
          });

          ws.on('error', (err) => console.error('WS error:', err));
        }
      } catch (e) {
        console.error(e);
      }
      res.writeHead(200);
      res.end('ok');
    });
    return;
  }

  res.writeHead(404);
  res.end();
});

server.listen(PORT, () => console.log(`Server + portal running on port ${PORT}`));
