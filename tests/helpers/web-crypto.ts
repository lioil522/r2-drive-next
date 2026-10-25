import { vi } from 'vitest';

// Node and recent local workerd builds accept more iterations than production
// Workers. Reproduce the limit observed in the deployed /api/setup logs.
export function enforceWorkersPbkdf2Limit() {
  const deriveBits = crypto.subtle.deriveBits.bind(crypto.subtle);
  return vi.spyOn(crypto.subtle, 'deriveBits').mockImplementation((algorithm, key, length) => {
    if (typeof algorithm !== 'string' && algorithm.name === 'PBKDF2' && 'iterations' in algorithm && Number(algorithm.iterations) > 100_000) {
      throw new DOMException(`Pbkdf2 failed: iteration counts above 100000 are not supported (requested ${algorithm.iterations}).`, 'NotSupportedError');
    }
    return deriveBits(algorithm, key, length);
  });
}
