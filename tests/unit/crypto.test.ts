import { pbkdf2Sync } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { base64UrlDecode, constantTimeStringEqual, decryptJson, encryptJson, hashPassword, hashShareToken, signSession, verifyPassword, verifySession } from '../../worker/crypto';
import { enforceWorkersPbkdf2Limit } from '../helpers/web-crypto';

const base64Key = (value: number) => btoa(String.fromCharCode(...new Uint8Array(32).fill(value)));
const KEY = base64Key(0x5a);
const OTHER_KEY = base64Key(0x2b);

afterEach(() => { vi.restoreAllMocks(); });

describe('password hash runtime compatibility', () => {
  it('hashes and verifies passwords under the production Workers iteration cap', async () => {
    enforceWorkersPbkdf2Limit();
    const password = 'test-password-你好-123';
    const first = await hashPassword(password);
    const second = await hashPassword(password);
    expect(first.salt).not.toBe(second.salt);
    expect(first.hash).not.toBe(second.hash);
    const expected = pbkdf2Sync(password, base64UrlDecode(first.salt), 100_000, 32, 'sha256').toString('base64url');
    expect(first.hash).toBe(`pbkdf2-sha256$100000$${expected}`);
    expect(await verifyPassword(password, first.salt, first.hash)).toBe(true);
    expect(await verifyPassword('wrong-password', first.salt, first.hash)).toBe(false);
    expect(await verifyPassword(password, second.salt, first.hash)).toBe(false);
  });

  it('verifies existing unversioned 310000-iteration hashes without reinterpreting their cost', async () => {
    const password = 'legacy-password-123';
    const salt = Buffer.from('0123456789abcdef');
    const hash = pbkdf2Sync(password, salt, 310_000, 32, 'sha256').toString('base64url');
    expect(await verifyPassword(password, salt.toString('base64url'), hash)).toBe(true);
    expect(await verifyPassword('wrong-password', salt.toString('base64url'), hash)).toBe(false);
    const lowerCostHash = pbkdf2Sync(password, salt, 100_000, 32, 'sha256').toString('base64url');
    expect(await verifyPassword(password, salt.toString('base64url'), lowerCostHash)).toBe(false);
    expect(await verifyPassword(password, salt.toString('base64url'), `pbkdf2-sha256$100000$${hash}`)).toBe(false);
  });

  it('rejects malformed and unsupported hash formats before deriving a password', async () => {
    const derive = enforceWorkersPbkdf2Limit();
    const salt = Buffer.from('0123456789abcdef').toString('base64url');
    for (const hash of ['', 'invalid', 'pbkdf2-sha256$100000$', `pbkdf2-sha256$1$${'a'.repeat(43)}`, `pbkdf2-sha256$999999999$${'a'.repeat(43)}`, `pbkdf2-sha256$100000$${'a'.repeat(43)}$extra`]) {
      expect(await verifyPassword('password', salt, hash)).toBe(false);
    }
    expect(derive).not.toHaveBeenCalled();
  });
});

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
