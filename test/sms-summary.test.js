const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  sanitizeGsm7,
  clipSms,
  formatSmsBody,
  fallbackSummary,
  stripCallTokens,
  collectCallTranscript,
  callerSpeechText,
  SMS_MAX_CHARS
} = require('../server');

describe('SMS formatting', () => {
  it('strips SUMMARY_READY and TRANSFER_NOW tokens', () => {
    assert.equal(stripCallTokens('Hi SUMMARY_READY there TRANSFER_NOW'), 'Hi there');
  });

  it('replaces smart quotes, dashes, and emoji so the text stays GSM-7', () => {
    const clean = sanitizeGsm7('Jane’s “quote” — call me 😀 now');
    assert.equal(clean, "Jane's \"quote\" - call me now");
    assert.equal(sanitizeGsm7('plain GSM text 123'), 'plain GSM text 123');
  });

  it('caps the SMS at 306 GSM septets', () => {
    const clipped = clipSms('x'.repeat(400));
    assert.ok(clipped.length <= SMS_MAX_CHARS);
    const euro = clipSms('€'.repeat(200));
    let septets = 0;
    for (const ch of euro) septets += ch === '€' ? 2 : 1;
    assert.ok(septets <= SMS_MAX_CHARS);
  });

  it('formats a short business SMS and an ended-early SMS', () => {
    assert.equal(
      formatSmsBody('Inter Jump', 'Jane, 021 000 000, wants a quote.'),
      'Inter Jump call: Jane, 021 000 000, wants a quote.'
    );
    const early = formatSmsBody('Inter Jump', 'Jane asked for a callback.', true);
    assert.equal(early, 'Inter Jump call (ended early): Jane asked for a callback.');
    const long = formatSmsBody('Inter Jump', 'n'.repeat(400));
    assert.ok(long.length <= SMS_MAX_CHARS);
    assert.match(long, /^Inter Jump call: /);
  });

  it('builds a hard-capped fallback from caller lines', () => {
    const text = fallbackSummary('Receptionist greeting '.repeat(40), 'Caller: I need a quote for Saturday');
    assert.match(text, /I need a quote/);
    assert.ok(text.length <= 280);
  });
});

describe('caller speech detection', () => {
  it('treats input transcription as caller speech and ignores a silent hangup', () => {
    const spoken = {
      transcript: '',
      callerTranscript: '',
      receptionistTranscript: '',
      callerTurns: [],
      callerByItem: {},
      sawCallerEvents: false
    };
    collectCallTranscript(spoken, {
      type: 'response.output_audio_transcript.done',
      transcript: 'Hi, you have reached Inter Jump. SUMMARY_READY'
    });
    collectCallTranscript(spoken, {
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'item-1',
      transcript: 'This is Jane, please call me back.'
    });
    assert.match(callerSpeechText(spoken), /This is Jane/);
    assert.equal(stripCallTokens(spoken.transcript).includes('SUMMARY_READY'), false);

    const silent = {
      transcript: '',
      callerTranscript: '',
      receptionistTranscript: '',
      callerTurns: [],
      callerByItem: {},
      sawCallerEvents: false
    };
    collectCallTranscript(silent, {
      type: 'response.output_audio_transcript.done',
      transcript: 'Hi, you have reached Inter Jump.'
    });
    assert.equal(callerSpeechText(silent), '');
  });
});
