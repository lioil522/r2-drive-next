const encoder = new TextEncoder();
const decoder = new TextDecoder();

// Web Crypto's BufferSource typings require ArrayBuffer-backed views on recent TypeScript versions.
// Copy to a real ArrayBuffer so callers are safe even if their original view is ArrayBufferLike.
function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + 0x8000, bytes.length)));
  }
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function base64UrlEncode(value: string | Uint8Array): string {
  const bytes = typeof value === 'string' ? encoder.encode(value) : value;
  return bytesToBase64(bytes).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

export function base64UrlDecode(value: string): Uint8Array {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  return base64ToBytes(normalized + '='.repeat((4 - normalized.length % 4) % 4));
}

export function randomId(): string {
  return crypto.randomUUID();
}

export function randomToken(byteCount = 32): string {
  return base64UrlEncode(crypto.getRandomValues(new Uint8Array(byteCount)));
}

function decodeEncryptionKey(encoded: string): Uint8Array {
  const key = base64ToBytes(encoded.trim());
  if (key.byteLength !== 32) throw new Error('ENCRYPTION_KEY must be a Base64-encoded 32-byte key.');
  return key;
}

async function aesKey(encoded: string, usages: KeyUsage[]): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', toArrayBuffer(decodeEncryptionKey(encoded)), 'AES-GCM', false, usages);
}

export async function encryptJson(value: unknown, encodedKey: string): Promise<string> {
  const key = await aesKey(encodedKey, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = encoder.encode(JSON.stringify(value));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: toArrayBuffer(iv) }, key, toArrayBuffer(plaintext));
  return `v1.${base64UrlEncode(iv)}.${base64UrlEncode(new Uint8Array(ciphertext))}`;
}

export async function decryptJson<T>(value: string, encodedKey: string): Promise<T> {
  const [version, ivValue, ciphertextValue] = value.split('.');
  if (version !== 'v1' || !ivValue || !ciphertextValue) throw new Error('Unsupported encrypted credential format.');
  const key = await aesKey(encodedKey, ['decrypt']);
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(base64UrlDecode(ivValue)) },
    key,
    toArrayBuffer(base64UrlDecode(ciphertextValue)),
  );
  return JSON.parse(decoder.decode(plaintext)) as T;
}

// Production Workers can cap PBKDF2 at 100,000 even when local workerd allows more.
const PASSWORD_ITERATIONS = 100_000;
const PASSWORD_HASH_PREFIX = `pbkdf2-sha256$${PASSWORD_ITERATIONS}$`;
const LEGACY_PASSWORD_ITERATIONS = 310_000;

async function passwordBits(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: toArrayBuffer(salt), iterations }, key, 256);
  return new Uint8Array(bits);
}

export async function hashPassword(password: string): Promise<{ salt: string; hash: string }> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await passwordBits(password, salt, PASSWORD_ITERATIONS);
  return { salt: base64UrlEncode(salt), hash: `${PASSWORD_HASH_PREFIX}${base64UrlEncode(hash)}` };
}

export async function verifyPassword(password: string, salt: string, expectedHash: string): Promise<boolean> {
  try {
    const versioned = expectedHash.startsWith(PASSWORD_HASH_PREFIX);
    const encodedHash = versioned ? expectedHash.slice(PASSWORD_HASH_PREFIX.length) : expectedHash;
    // Only accept the current format or legacy raw 32-byte hashes. Never take
    // arbitrary iteration counts from stored data or reinterpret legacy hashes.
    if (!/^[A-Za-z0-9_-]{43}$/.test(encodedHash)) return false;
    const actual = await passwordBits(password, base64UrlDecode(salt), versioned ? PASSWORD_ITERATIONS : LEGACY_PASSWORD_ITERATIONS);
    const expected = base64UrlDecode(encodedHash);
    if (actual.length !== expected.length) return false;
    let diff = 0;
    for (let i = 0; i < actual.length; i += 1) diff |= actual[i] ^ expected[i];
    return diff === 0;
  } catch {
    return false;
  }
}

async function hmacKey(secret: string, usage: KeyUsage[]): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, usage);
}

export async function signSession(username: string, secret: string, ttlSeconds: number, sessionVersion = 0): Promise<string> {
  const payload = base64UrlEncode(JSON.stringify({
    sub: username,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
    nonce: randomToken(12),
    version: sessionVersion,
  }));
  const key = await hmacKey(secret, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(payload));
  return `${payload}.${base64UrlEncode(new Uint8Array(signature))}`;
}

export async function verifySession(token: string, secret: string): Promise<{ username: string; exp: number; sessionVersion: number } | null> {
  try {
    const [payload, signature, extra] = token.split('.');
    if (!payload || !signature || extra !== undefined) return null;
    const key = await hmacKey(secret, ['verify']);
    const valid = await crypto.subtle.verify('HMAC', key, toArrayBuffer(base64UrlDecode(signature)), encoder.encode(payload));
    if (!valid) return null;
    const parsed = JSON.parse(decoder.decode(base64UrlDecode(payload))) as { sub?: string; exp?: number; version?: number };
    // Cookies from installations predating credential changes belong to version zero.
    const sessionVersion = parsed.version === undefined ? 0 : parsed.version;
    if (typeof parsed.sub !== 'string' || !parsed.sub || !Number.isSafeInteger(parsed.exp) || parsed.exp! <= Math.floor(Date.now() / 1000)) return null;
    if (!Number.isSafeInteger(sessionVersion) || sessionVersion < 0) return null;
    return { username: parsed.sub, exp: parsed.exp!, sessionVersion };
  } catch {
    return null;
  }
}

export async function sha256Hex(value: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function hashShareToken(token: string): Promise<string> {
  return base64UrlEncode(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(token))));
}

export function constantTimeStringEqual(left: string, right: string): boolean {
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  const max = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < max; i += 1) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

export function utf8(value: string): Uint8Array {
  return encoder.encode(value);
}

export function utf8String(value: Uint8Array): string {
  return decoder.decode(value);
}
