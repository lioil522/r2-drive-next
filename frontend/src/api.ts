export class ApiError extends Error {
  constructor(message: string, public status: number, public code?: string) {
    super(message);
    this.name = 'ApiError';
  }
}

export async function api<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !(init.body instanceof FormData) && !headers.has('content-type')) headers.set('content-type', 'application/json');
  const response = await fetch(path.startsWith('/api') ? path : `/api${path}`, { ...init, headers, credentials: 'same-origin' });
  if (response.status === 204) return undefined as T;
  const body = await response.json().catch(() => ({})) as { error?: string; code?: string } & T;
  if (!response.ok) throw new ApiError(body.error ?? `Request failed (${response.status}).`, response.status, body.code);
  return body as T;
}

export const jsonBody = (body: unknown): RequestInit => ({ method: 'POST', body: JSON.stringify(body) });

export function xhrPut(url: string, blob: Blob, onProgress: (loaded: number) => void, contentType = blob.type || 'application/octet-stream', signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const cleanup = () => signal?.removeEventListener('abort', abort);
    const abort = () => xhr.abort();
    const rejectAsPaused = () => { cleanup(); reject(new DOMException('Upload paused.', 'AbortError')); };
    if (signal?.aborted) { rejectAsPaused(); return; }
    xhr.open('PUT', url);
    xhr.setRequestHeader('Content-Type', contentType);
    xhr.upload.onprogress = (event) => onProgress(event.loaded);
    xhr.onload = () => {
      cleanup();
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else reject(new Error(`Storage upload failed (${xhr.status}).`));
    };
    xhr.onerror = () => { cleanup(); reject(new Error('R2 上传请求发生网络错误或浏览器跨域拦截。请先到“账号与存储桶”中点击对应桶的“自动配置 / 修复 CORS”，再重试；若仍失败，请检查浏览器 Network 中失败请求的详情。')); };
    xhr.onabort = rejectAsPaused;
    signal?.addEventListener('abort', abort, { once: true });
    xhr.send(blob);
  });
}
