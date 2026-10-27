import { describe, expect, it } from 'vitest';
import { isIpv4Literal, isIpv6Literal, isIpLiteral } from '../../worker/ip';

describe('IPv4 literal validation', () => {
  it.each(['0.0.0.0', '192.0.2.1', '255.255.255.255', '8.8.8.8', '1.2.3.4'])('accepts %s', (value) => {
    expect(isIpv4Literal(value)).toBe(true);
  });

  it.each([
    '256.0.0.1', '999.999.999.999', '1.2.3', '1.2.3.4.5', '1.2.3.', '.1.2.3',
    '01.2.3.4', '1.02.3.4', '1.2.03.4', '1.2.3.004', '1.2.3.-1', '1.2.3.4:443', ' 1.2.3.4',
  ])('rejects %s', (value) => {
    expect(isIpv4Literal(value)).toBe(false);
  });
});

describe('IPv6 literal validation', () => {
  it.each([
    '::', '::1', '1::', '1::2', '1:2:3:4:5:6:7:8', '2001:db8::1', '2001:db8::8a2e:370:7334',
    'fe80::1', '::ffff:192.0.2.1', '::192.0.2.1', '64:ff9b::192.0.2.128',
    '1:2:3:4:5:6:192.0.2.1', '2001:db8:0:0:0:0:2:1',
  ])('accepts %s', (value) => {
    expect(isIpv6Literal(value)).toBe(true);
  });

  it.each([
    // Wrong group count.
    '1:2:3:4:5:6:7:8:9', '1:2:3:4:5:6:7', '1:2:3:4:5:6:7:8:9:a',
    // Invalid compression.
    '1:::2', '1::2::3', ':::1', '1:::',
    // Leading/trailing single colon without compression.
    ':1', '1:', ':1:2:3:4:5:6:7:8',
    // Oversized groups (more than four hex digits).
    '12345::1', '1:12345::2', '2001:db8::12345',
    // Invalid characters / forms.
    'gggg::1', '1:2:3:4:5:6:7:8:9:10:11:12', 'fe80::1%eth0', 'fe80::1%25eth0',
    '[::1]', '[::1]:443', '[2001:db8::1]:80', ' 2001:db8::1', '2001:db8::1 ',
    // Malformed embedded IPv4.
    '::ffff:999.0.2.1', '::ffff:192.0.2', '::ffff:192.0.2.1.1', '::ffff:01.2.3.4',
    // IPv4 in a non-final position.
    '192.0.2.1::1', '::192.0.2.1:1',
  ])('rejects %s', (value) => {
    expect(isIpv6Literal(value)).toBe(false);
  });
});

describe('isIpLiteral', () => {
  it.each(['192.0.2.1', '::1', '2001:db8::1', '::ffff:192.0.2.1'])('accepts %s', (value) => {
    expect(isIpLiteral(value)).toBe(true);
  });

  it.each(['', 'not-an-ip', '1:2:3:4:5:6:7:8:9', '1:::2', ':1', '1:', '12345::1', '1.2.3.4:443'])('rejects %s', (value) => {
    expect(isIpLiteral(value)).toBe(false);
  });
});
