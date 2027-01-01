const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  extractE164,
  attachRecordingToData,
  recordingAlreadyAttached,
  playHref,
  MATCH_WINDOW_MS
} = require('../server');

describe('recording matching', () => {
  it('extracts E.164 from PSTN and SIP To values', () => {
    assert.equal(extractE164('+19452125796'), '+19452125796');
    assert.equal(extractE164('sip:+19452125796@sip.voice.x.ai;transport=tls'), '+19452125796');
    assert.equal(extractE164(''), '');
  });

  it('attaches to the most recent unmatched call within 15 minutes', () => {
    const start = Date.parse('2027-01-01T02:00:00.000Z');
    const data = {
      '+19452125796': {
        calls: [
          { time: 'later', timeIso: '2027-01-01T02:04:00.000Z', summary: 'second', recording: '' },
          { time: 'earlier', timeIso: '2027-01-01T01:20:00.000Z', summary: 'first', recording: '' }
        ]
      }
    };
    const result = attachRecordingToData(data, {
      number: '+19452125796',
      recordingSid: 'REaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      callSid: 'CAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      callStartMs: start
    });
    assert.equal(result.attached, true);
    assert.equal(result.created, false);
    assert.equal(data['+19452125796'].calls[0].recordingSid, 'REaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    assert.equal(data['+19452125796'].calls[0].callSid, 'CAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    assert.equal(playHref(data['+19452125796'].calls[0]), '/recordings/REaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    assert.equal(data['+19452125796'].calls[1].recording, '');
  });

  it('creates a no-summary entry when nothing matches', () => {
    const data = { '+15551212': { calls: [{ timeIso: '2027-01-01T00:00:00.000Z', summary: 'old', recording: '' }] } };
    const result = attachRecordingToData(data, {
      number: '+15551212',
      recordingSid: 'REbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      callSid: 'CAbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      callStartMs: Date.parse('2027-01-01T02:00:00.000Z')
    });
    assert.equal(result.created, true);
    assert.equal(data['+15551212'].calls[0].summary, '(no summary)');
    assert.equal(data['+15551212'].calls[0].recordingSid, 'REbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
  });

  it('does not attach the same RecordingSid twice', () => {
    const data = { '+15551212': { calls: [] } };
    const payload = {
      number: '+15551212',
      recordingSid: 'REcccccccccccccccccccccccccccccccc',
      callSid: 'CAcccccccccccccccccccccccccccccccc',
      callStartMs: Date.now()
    };
    assert.equal(attachRecordingToData(data, payload).attached, true);
    assert.equal(recordingAlreadyAttached(data, payload.recordingSid), true);
    assert.equal(attachRecordingToData(data, payload).reason, 'duplicate');
    assert.equal(data['+15551212'].calls.length, 1);
  });

  it('ignores calls outside the match window', () => {
    const start = Date.now();
    const data = {
      '+15551212': {
        calls: [{ timeIso: new Date(start - MATCH_WINDOW_MS - 1000).toISOString(), summary: 'old', recording: '' }]
      }
    };
    const result = attachRecordingToData(data, {
      number: '+15551212',
      recordingSid: 'REdddddddddddddddddddddddddddddddd',
      callSid: 'CAdddddddddddddddddddddddddddddddd',
      callStartMs: start
    });
    assert.equal(result.created, true);
    assert.equal(data['+15551212'].calls.length, 2);
  });
});
