import { afterEach, describe, expect, it, vi } from 'vitest';
import { xhrPut } from '../../frontend/src/api';

class MockXMLHttpRequest {
  static instance: MockXMLHttpRequest;
  upload = {};
  status = 200;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  open = vi.fn();
  setRequestHeader = vi.fn();
  send = vi.fn();
  abort = vi.fn(() => this.onabort?.());

  constructor() { MockXMLHttpRequest.instance = this; }
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('xhrPut', () => {
  it('aborts the active request when its signal is cancelled', async () => {
    vi.stubGlobal('XMLHttpRequest', MockXMLHttpRequest);
    const controller = new AbortController();
    const upload = xhrPut('https://storage.test/object', new Blob(['data']), () => {}, undefined, controller.signal);

    controller.abort();

    expect(MockXMLHttpRequest.instance.abort).toHaveBeenCalledOnce();
    await expect(upload).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('resolves after a successful storage response', async () => {
    vi.stubGlobal('XMLHttpRequest', MockXMLHttpRequest);
    const upload = xhrPut('https://storage.test/object', new Blob(['data']), () => {});

    MockXMLHttpRequest.instance.onload?.();

    await expect(upload).resolves.toBeUndefined();
  });
});
