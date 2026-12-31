const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-call-'));
process.env.CONFIG_PATH = path.join(tmpDir, 'number-config.json');
process.env.YOUR_MOBILE_NUMBER = '+64210000000';
process.env.TWILIO_FROM_NUMBER = '+14642498042';

const serverModule = require('../server');

function request(port, method, url, body) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: url,
      method,
      headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}
    }, res => {
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('phone normalization', () => {
  it('extracts E.164 from SIP To headers', () => {
    assert.equal(serverModule.normalizePhone('sip:+19452125796@sip.voice.x.ai'), '+19452125796');
    assert.equal(serverModule.normalizePhone('<sip:+19452125796@sip.voice.x.ai>'), '+19452125796');
    assert.equal(serverModule.normalizePhone('+64211218957'), '+64211218957');
  });

  it('reads From and To from sip_headers', () => {
    const parties = serverModule.extractCallParties({
      sip_headers: [
        { name: 'From', value: 'sip:+64211218957@sip.voice.x.ai' },
        { name: 'To', value: 'sip:+19452125796@sip.voice.x.ai' }
      ]
    });
    assert.equal(parties.calledNumber, '+19452125796');
    assert.equal(parties.callerNumber, '+64211218957');
  });
});

describe('per-number config', () => {
  beforeEach(() => {
    serverModule.loadNumberConfigs();
  });

  it('stores prompt, summary_mobile, and summary_email under a normalized number', () => {
    const saved = serverModule.saveNumberConfig('+19452125796', {
      prompt: 'You are a professional AI receptionist for Inter Jump.',
      summary_mobile: '+64211218957',
      summary_email: 'info@inter-jump.com'
    });
    assert.equal(saved.key, '+19452125796');
    const found = serverModule.getNumberConfig('sip:+19452125796@sip.voice.x.ai');
    assert.equal(found.summary_mobile, '+64211218957');
    assert.equal(found.summary_email, 'info@inter-jump.com');
    assert.match(found.prompt, /Inter Jump/);
  });

  it('loads legacy prompt-only files', () => {
    const legacy = { '+15551212': 'legacy prompt' };
    const merged = serverModule.mergeConfigs({}, legacy);
    assert.equal(merged['+15551212'].prompt, 'legacy prompt');
  });
});

describe('summaries', () => {
  it('clips SMS text to about two segments', () => {
    const clipped = serverModule.clipSms('x'.repeat(400));
    assert.ok(clipped.length <= serverModule.SMS_MAX_CHARS);
  });

  it('builds a fallback summary with business and caller details', () => {
    const text = serverModule.fallbackSummary({
      businessName: 'Inter Jump',
      calledNumber: '+19452125796',
      callerNumber: '+64211218957',
      transcript: 'Caller: I need a quote'
    });
    assert.match(text, /Inter Jump/);
    assert.match(text, /\+19452125796/);
    assert.match(text, /\+64211218957/);
  });

  it('collects caller and receptionist transcript turns', () => {
    const call = { turns: [], transferred: false, callId: 'c1' };
    serverModule.collectRealtimeEvent(call, {
      type: 'response.output_audio_transcript.done',
      transcript: 'Hi, you have reached Inter Jump.'
    });
    serverModule.collectRealtimeEvent(call, {
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: 'This is Jane, please call me back.'
    });
    const formatted = serverModule.formatTranscript(call);
    assert.match(formatted, /Receptionist: Hi, you have reached Inter Jump/);
    assert.match(formatted, /Caller: This is Jane/);
  });
});

describe('HTTP API', () => {
  let port;

  before(async () => {
    await new Promise(resolve => serverModule.server.listen(0, '127.0.0.1', resolve));
    port = serverModule.server.address().port;
  });

  after(async () => {
    await new Promise(resolve => serverModule.server.close(resolve));
  });

  it('keeps /set-prompt backward compatible and stores summary fields', async () => {
    const missing = await request(port, 'POST', '/set-prompt', { number: '+19452125796' });
    assert.equal(missing.status, 400);
    assert.equal(missing.body, 'missing number or prompt');

    const ok = await request(port, 'POST', '/set-prompt', {
      number: '+19452125796',
      prompt: 'You are a professional AI receptionist for Inter Jump.',
      summary_mobile: '+64211218957',
      summary_email: 'info@inter-jump.com'
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.body, 'ok');

    const found = serverModule.getNumberConfig('+19452125796');
    assert.equal(found.summary_mobile, '+64211218957');
    assert.equal(found.summary_email, 'info@inter-jump.com');
  });

  it('still accepts webhook posts', async () => {
    const res = await request(port, 'POST', '/webhook', { type: 'ping' });
    assert.equal(res.status, 200);
    assert.equal(res.body, 'ok');
  });
});
