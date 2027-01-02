const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const customersFile = path.join(process.cwd(), 'customers.json');
const serverModule = require('../server');

function readCustomers() {
  try { return JSON.parse(fs.readFileSync(customersFile, 'utf8')); } catch { return {}; }
}

describe('call summary emails', () => {
  const sent = [];

  before(() => {
    process.env.BREVO_API_KEY = 'brevo-test-key';
  });

  after(() => {
    delete process.env.BREVO_API_KEY;
    serverModule.setBrevoFetchForTests(null);
    serverModule.setRecordingDownloadForTests(null);
    serverModule.clearSummaryEmailTimersForTests();
    try { fs.unlinkSync(customersFile); } catch {}
  });

  beforeEach(() => {
    sent.length = 0;
    try { fs.unlinkSync(customersFile); } catch {}
    process.env.BREVO_API_KEY = 'brevo-test-key';
    serverModule.setBrevoFetchForTests(async (url, opts) => {
      sent.push({ url: String(url), headers: opts.headers, body: JSON.parse(opts.body) });
      return { ok: true, status: 201, async text() { return '{"messageId":"test"}'; } };
    });
    serverModule.setRecordingDownloadForTests(async () => ({
      tooLarge: false,
      buffer: Buffer.from('fake-mp3')
    }));
  });

  afterEach(() => {
    serverModule.clearSummaryEmailTimersForTests();
  });

  it('builds a subject and UTC body with summary details', () => {
    const message = serverModule.buildCallSummaryEmail({
      customer: { business_name: 'Acme Plumbing' },
      call: {
        caller: '+12145550100',
        timeIso: '2027-01-02T15:04:05.000Z',
        summary: 'Jane asked for a quote.',
        transcript: 'Jane needs a water heater quote tomorrow.'
      },
      attachmentIncluded: false
    });
    assert.equal(message.subject, 'New call from +12145550100 - Acme Plumbing');
    assert.match(message.text, /Caller: \+12145550100/);
    assert.match(message.text, /2027-01-02 15:04:05 UTC/);
    assert.match(message.text, /Jane asked for a quote/);
    assert.match(message.text, /water heater quote/);
    assert.match(message.text, /portal/);
  });

  it('skips sending when BREVO_API_KEY is missing', async () => {
    delete process.env.BREVO_API_KEY;
    fs.writeFileSync(customersFile, JSON.stringify({
      '+15550004111': {
        business_name: 'Skip Co',
        summary_email: 'desk@skip.test',
        calls: [{ id: 'call-skip', summary: 'Need a callback', summaryEmailStatus: 'pending', timeIso: '2027-01-02T15:04:05.000Z' }]
      }
    }));
    const result = await serverModule.sendPendingCallSummaryEmail('+15550004111', 'call-skip', { allowWithoutRecording: true });
    assert.equal(result.sent, false);
    assert.equal(result.reason, 'missing-key');
    assert.equal(sent.length, 0);
  });

  it('does not send when the summary email is empty', async () => {
    fs.writeFileSync(customersFile, JSON.stringify({
      '+15550004222': {
        business_name: 'No Email Co',
        summary_email: '',
        calls: [{ id: 'call-none', summary: 'Need a callback', summaryEmailStatus: 'pending' }]
      }
    }));
    const result = await serverModule.sendPendingCallSummaryEmail('+15550004222', 'call-none', { allowWithoutRecording: true });
    assert.equal(result.reason, 'no-email');
    assert.equal(sent.length, 0);
    assert.equal(readCustomers()['+15550004222'].calls[0].summaryEmailStatus, 'skipped');
  });

  it('attaches a small recording and sends through Brevo', async () => {
    fs.writeFileSync(customersFile, JSON.stringify({
      '+15550004333': {
        business_name: 'Mail Co',
        summary_email: 'desk@mail.test',
        calls: [{
          id: 'call-mail',
          caller: '+12145550999',
          summary: 'Pat wants service.',
          transcript: 'Pat asked for Friday service.',
          recordingSid: 'REaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          summaryEmailStatus: 'pending',
          timeIso: '2027-01-02T16:00:00.000Z'
        }]
      }
    }));
    const result = await serverModule.sendPendingCallSummaryEmail('+15550004333', 'call-mail');
    assert.equal(result.sent, true);
    assert.equal(result.attached, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].url, 'https://api.brevo.com/v3/smtp/email');
    assert.equal(sent[0].headers['api-key'], 'brevo-test-key');
    assert.equal(sent[0].body.sender.email, 'hello@cdscalls.com');
    assert.equal(sent[0].body.sender.name, 'CDS Call Services');
    assert.equal(sent[0].body.to[0].email, 'desk@mail.test');
    assert.equal(sent[0].body.subject, 'New call from +12145550999 - Mail Co');
    assert.equal(sent[0].body.attachment[0].name, 'call-recording-REaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.mp3');
    assert.equal(Buffer.from(sent[0].body.attachment[0].content, 'base64').toString(), 'fake-mp3');
    assert.equal(readCustomers()['+15550004333'].calls[0].summaryEmailStatus, 'sent');
  });

  it('links to the portal when the recording is too large', async () => {
    serverModule.setRecordingDownloadForTests(async () => ({ tooLarge: true, buffer: null }));
    fs.writeFileSync(customersFile, JSON.stringify({
      '+15550004444': {
        business_name: 'Big Co',
        summary_email: 'desk@big.test',
        calls: [{
          id: 'call-big',
          caller: '+12145550888',
          summary: 'Long call.',
          recordingSid: 'REbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          summaryEmailStatus: 'pending',
          timeIso: '2027-01-02T16:00:00.000Z'
        }]
      }
    }));
    const result = await serverModule.sendPendingCallSummaryEmail('+15550004444', 'call-big');
    assert.equal(result.sent, true);
    assert.equal(result.attached, false);
    assert.equal(sent[0].body.attachment, undefined);
    assert.match(sent[0].body.textContent, /calls page/);
  });

  it('waits for a recording, then sends after it is attached', async () => {
    fs.writeFileSync(customersFile, JSON.stringify({
      '+15550004555': {
        business_name: 'Wait Co',
        summary_email: 'desk@wait.test',
        calls: [{
          id: 'call-wait',
          caller: '+12145550777',
          summary: 'Caller left a message.',
          transcript: 'Please call me back.',
          summaryEmailStatus: 'pending',
          timeIso: '2027-01-02T17:00:00.000Z'
        }]
      }
    }));
    await serverModule.queueCallSummaryEmail('+15550004555', readCustomers()['+15550004555'].calls[0]);
    assert.equal(sent.length, 0);
    const customers = readCustomers();
    customers['+15550004555'].calls[0].recordingSid = 'REcccccccccccccccccccccccccccccccc';
    customers['+15550004555'].calls[0].recording = '/recordings/REcccccccccccccccccccccccccccccccc';
    fs.writeFileSync(customersFile, JSON.stringify(customers, null, 2));
    const result = await serverModule.sendPendingCallSummaryEmail('+15550004555', 'call-wait');
    assert.equal(result.sent, true);
    assert.equal(sent.length, 1);
  });

  it('sends without a recording after the trunk lookup fallback', async () => {
    fs.writeFileSync(customersFile, JSON.stringify({
      '+19452125796': {
        business_name: 'Inter Jump',
        summary_email: 'info@inter-jump.com',
        calls: [{
          id: 'call-trunk',
          caller: '+64211234567',
          summary: 'Caller asked for a callback.',
          summaryEmailStatus: 'pending',
          timeIso: '2027-01-02T04:53:00.000Z'
        }]
      }
    }));
    const waiting = await serverModule.sendPendingCallSummaryEmail('+19452125796', 'call-trunk');
    assert.equal(waiting.reason, 'waiting-for-recording');
    assert.equal(sent.length, 0);
    await serverModule.flushPendingSummaryEmails('+19452125796', { allowWithoutRecording: true });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].body.to[0].email, 'info@inter-jump.com');
    assert.equal(sent[0].body.attachment, undefined);
    assert.match(sent[0].body.subject, /Inter Jump/);
    assert.equal(readCustomers()['+19452125796'].calls[0].summaryEmailStatus, 'sent');
  });

  it('resumes a pending summary email that is older than the fallback window', async () => {
    fs.writeFileSync(customersFile, JSON.stringify({
      '+15550004777': {
        business_name: 'Resume Co',
        summary_email: 'desk@resume.test',
        calls: [{
          id: 'call-resume',
          summary: 'Please call back.',
          summaryEmailStatus: 'pending',
          timeIso: '2027-01-01T00:00:00.000Z'
        }]
      }
    }));
    const resumed = await serverModule.resumePendingSummaryEmails();
    assert.equal(resumed, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].body.to[0].email, 'desk@resume.test');
    assert.equal(readCustomers()['+15550004777'].calls[0].summaryEmailStatus, 'sent');
  });

  it('logs Brevo failures without throwing', async () => {
    serverModule.setBrevoFetchForTests(async () => {
      throw new Error('brevo down');
    });
    fs.writeFileSync(customersFile, JSON.stringify({
      '+15550004666': {
        business_name: 'Fail Mail Co',
        summary_email: 'desk@failmail.test',
        calls: [{ id: 'call-fail', summary: 'Need help', summaryEmailStatus: 'pending' }]
      }
    }));
    const result = await serverModule.sendPendingCallSummaryEmail('+15550004666', 'call-fail', { allowWithoutRecording: true });
    assert.equal(result.sent, false);
    assert.equal(result.reason, 'send-failed');
    assert.equal(readCustomers()['+15550004666'].calls[0].summaryEmailStatus, 'pending');
  });
});
