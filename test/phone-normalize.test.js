const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizePhoneNumber,
  canonicalCustomerNumber,
  normalizeCustomerPhoneFields,
  parseForm,
  mergeCustomerRecords
} = require('../server');

describe('phone number normalization', () => {
  it('normalizes common US phone formats to E.164', () => {
    assert.equal(normalizePhoneNumber('+19452125796'), '+19452125796');
    assert.equal(normalizePhoneNumber('19452125796'), '+19452125796');
    assert.equal(normalizePhoneNumber('1 9452125796'), '+19452125796');
    assert.equal(normalizePhoneNumber(' 19452125796'), '+19452125796');
    assert.equal(normalizePhoneNumber('(945) 212-5796'), '+19452125796');
    assert.equal(normalizePhoneNumber('2143931227'), '+12143931227');
    assert.equal(normalizePhoneNumber('(214) 393-1227'), '+12143931227');
    assert.equal(normalizePhoneNumber(' 64211218957'), '+64211218957');
    assert.equal(normalizePhoneNumber('64211218957'), '+64211218957');
    assert.equal(canonicalCustomerNumber('19452125796'), '+19452125796');
  });

  it('normalizes stored summary and transfer numbers, including a leading space', () => {
    const normalized = normalizeCustomerPhoneFields({
      summary_mobile: ' 64211218957',
      transfer_number: '(214) 393-1227',
      business_name: 'Inter Jump'
    });
    assert.equal(normalized.summary_mobile, '+64211218957');
    assert.equal(normalized.transfer_number, '+12143931227');
    assert.equal(normalized.business_name, 'Inter Jump');
  });

  it('keeps a leading plus when parsing browser form posts', () => {
    const raw = `number=${encodeURIComponent('+19452125796')}&business_name=${encodeURIComponent('Inter Jump')}`;
    const body = parseForm(raw);
    assert.equal(body.number, '+19452125796');
    assert.equal(body.business_name, 'Inter Jump');
  });

  it('merges profile edits from a duplicate without dropping login or calls', () => {
    const merged = mergeCustomerRecords(
      {
        business_name: 'Inter Jump',
        prompt: 'Original prompt',
        calls: [{ summary: 'kept', recordingSid: 'REaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }],
        login: { email: 'interjump@example.com', password_hash: 'scrypt$salt$hash', role: 'customer' }
      },
      {
        business_name: 'Inter Jump Edited',
        prompt: 'Edited prompt',
        summary_mobile: ' 64211218957',
        transfer_number: '2143931227',
        calls: []
      },
      { overlayDonorProfile: true }
    );
    assert.equal(merged.business_name, 'Inter Jump Edited');
    assert.equal(merged.prompt, 'Edited prompt');
    assert.equal(merged.calls.length, 1);
    assert.equal(merged.login.password_hash, 'scrypt$salt$hash');
    assert.equal(merged.summary_mobile, '+64211218957');
    assert.equal(merged.transfer_number, '+12143931227');
  });
});
