import { describe, expect, it } from 'vitest';
import { constantTimeStringEqual, decryptJson, encryptJson, hashShareToken, signSession, verifySession } from '../../worker/crypto';

const base64Key = (value: number) => btoa(String.fromCharCode(...new Uint8Array(32).fill(value)));
const KEY = base64Key(0x5a);
const OTHER_KEY = base64Key(0x2b);

describe('credential encryption', () => {
  it('round-trips JSON values using AES-GCM and a versioned envelope', async () => {
    const value = { accountId: '0123456789abcdef0123456789abcdef', accessKeyId: 'example', nested: { enabled: true } };
    const encrypted = await encryptJson(value, KEY);
    expect(encrypted.startsWith('v1.')).toBe(true);
    expect(await decryptJson(encrypted, KEY)).toEqual(value);
  });

  it('does not decrypt with a different key', async () => {
    const encrypted = await encryptJson({ secret: 'do not reveal' }, KEY);
    await expect(decryptJson(encrypted, OTHER_KEY)).rejects.toThrow();
  });
});

describe('session and share token utilities', () => {
  it('accepts a valid signed session and rejects a modified token', async () => {
    const token = await signSession('admin', 'a'.repeat(48), 300);
    expect(await verifySession(token, 'a'.repeat(48))).toMatchObject({ username: 'admin' });
    expect(await verifySession(`${token}x`, 'a'.repeat(48))).toBeNull();
    expect(await verifySession(token, 'b'.repeat(48))).toBeNull();
  });

  it('rejects expired sessions and hashes the same share token deterministically', async () => {
    const expired = await signSession('admin', 'a'.repeat(48), -1);
    expect(await verifySession(expired, 'a'.repeat(48))).toBeNull();
    expect(await hashShareToken('random-share-token')).toBe(await hashShareToken('random-share-token'));
    expect(await hashShareToken('random-share-token')).not.toBe('random-share-token');
  });

  it('compares secret strings without an early length-only success', () => {
    expect(constantTimeStringEqual('same-secret', 'same-secret')).toBe(true);
    expect(constantTimeStringEqual('same-secret', 'same-secretx')).toBe(false);
    expect(constantTimeStringEqual('', '')).toBe(true);
  });
});
