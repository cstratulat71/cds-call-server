const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizePhoneNumber,
  canonicalCustomerNumber,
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
    assert.equal(canonicalCustomerNumber('19452125796'), '+19452125796');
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
        calls: []
      },
      { overlayDonorProfile: true }
    );
    assert.equal(merged.business_name, 'Inter Jump Edited');
    assert.equal(merged.prompt, 'Edited prompt');
    assert.equal(merged.calls.length, 1);
    assert.equal(merged.login.password_hash, 'scrypt$salt$hash');
  });
});
