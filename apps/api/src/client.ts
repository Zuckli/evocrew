export class HarnessHttpError extends Error {
  constructor(readonly status: number, readonly body: Record<string, unknown>) {
    const base = String(body.error ?? 'harness_unavailable');
    const issues = Array.isArray(body.issues)
      ? body.issues
          .slice(0, 4)
          .map((item: unknown) => {
            if (!item || typeof item !== 'object') return String(item);
            const rec = item as { path?: unknown[]; message?: unknown };
            const pathStr = Array.isArray(rec.path) && rec.path.length ? rec.path.join('.') : 'body';
            return `${pathStr}: ${String(rec.message ?? 'invalid')}`;
          })
          .join('; ')
      : '';
    super(issues ? `${base} (${issues})` : base);
  }
}
export interface HarnessRawResult {
  status: number;
  headers: Readonly<Record<string, string>>;
  body: Buffer;
}
export interface HarnessStreamResult {
  status: number;
  headers: Readonly<Record<string, string>>;
  body: ReadableStream<Uint8Array> | null;
}
export interface HarnessClient {
  request<T = unknown>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T>;
  /** Byte pass-through for one-time download tickets or binary uploads; JSON clients may omit it. */
  raw?(method: 'GET' | 'POST' | 'PUT', path: string, body?: Buffer, contentType?: string): Promise<HarnessRawResult>;
  /** Unbuffered SSE stream pass-through. */
  stream?(path: string, extraHeaders?: Readonly<Record<string, string>>): Promise<HarnessStreamResult>;
}
export class HttpHarnessClient implements HarnessClient {
  constructor(readonly baseUrl: string, private readonly token: string, readonly timeoutMs = 10000) {}

  async request<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const response = await fetch(new URL(path, this.baseUrl), {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const result = (await response.json()) as Record<string, unknown>;
    if (!response.ok) throw new HarnessHttpError(response.status, result);
    return result as T;
  }

  async raw(method: 'GET' | 'POST' | 'PUT', path: string, body?: Buffer, contentType?: string): Promise<HarnessRawResult> {
    const response = await fetch(new URL(path, this.baseUrl), {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        ...(contentType ? { 'content-type': contentType } : {}),
      },
      ...(body ? { body: new Uint8Array(body) } : {}),
      signal: AbortSignal.timeout(this.timeoutMs * 3),
    });
    const headers: Record<string, string> = {};
    for (const [key, value] of response.headers) headers[key] = value;
    return { status: response.status, headers, body: Buffer.from(await response.arrayBuffer()) };
  }

  async stream(path: string, extraHeaders: Readonly<Record<string, string>> = {}): Promise<HarnessStreamResult> {
    const response = await fetch(new URL(path, this.baseUrl), {
      method: 'GET',
      headers: {
        ...extraHeaders,
        authorization: `Bearer ${this.token}`,
        accept: 'text/event-stream',
      },
    });
    const headers: Record<string, string> = {};
    for (const [key, value] of response.headers) headers[key] = value;
    return { status: response.status, headers, body: response.body };
  }
}
