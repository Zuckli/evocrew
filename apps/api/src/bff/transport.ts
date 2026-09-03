export interface BffForwardRequest {
  method: string;
  /** Path below `/bff/harness`, already rewritten to the Harness internal namespace. */
  path: string;
  headers: Readonly<Record<string, string>>;
  body: string | undefined;
}

export interface BffBinaryForwardRequest {
  method: string;
  path: string;
  headers: Readonly<Record<string, string>>;
  body: Uint8Array;
}

export interface BffForwardResponse {
  status: number;
  contentType: string;
  body: string;
}

/**
 * Byte-exact upstream response. `BffForwardResponse.body` is decoded text, which silently mangles a
 * binary artifact (verified deliverables are read straight back through the proxy), so downloads use
 * this shape instead.
 */
export interface BffRawResponse {
  status: number;
  contentType: string;
  headers: Record<string, string>;
  body: Uint8Array;
}

export interface BffStreamResponse {
  status: number;
  headers: Record<string, string>;
  body: ReadableStream<Uint8Array> | null;
}

export interface BffHarnessTransport {
  forward(request: BffForwardRequest): Promise<BffForwardResponse>;
  /** Binary pass-through for chunked attachment uploads. */
  forwardBinary?(request: BffBinaryForwardRequest): Promise<BffForwardResponse>;
  /** Byte-exact read for verified artifact downloads (no UTF-8 decoding). */
  forwardRaw?(request: BffForwardRequest): Promise<BffRawResponse>;
  /** Server-sent events must not be buffered: the browser needs each frame as it is produced. */
  stream?(request: BffForwardRequest): Promise<BffStreamResponse>;
}

/** Default BFF→Harness forward budget. Plan confirm + Plane reconcile routinely exceeds 10–60s. */
export const BFF_HARNESS_TIMEOUT_MS_DEFAULT = 120_000;

export class HttpBffHarnessTransport implements BffHarnessTransport {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs = BFF_HARNESS_TIMEOUT_MS_DEFAULT,
  ) {}

  async forward(request: BffForwardRequest): Promise<BffForwardResponse> {
    const response = await this.fetchImpl(new URL(request.path, this.baseUrl), {
      method: request.method,
      headers: { ...request.headers, authorization: `Bearer ${this.token}` },
      ...(request.body === undefined ? {} : { body: request.body }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    return { status: response.status, contentType: response.headers.get('content-type') ?? 'application/json', body: await response.text() };
  }

  async forwardBinary(request: BffBinaryForwardRequest): Promise<BffForwardResponse> {
    const response = await this.fetchImpl(new URL(request.path, this.baseUrl), {
      method: request.method,
      headers: { ...request.headers, authorization: `Bearer ${this.token}` },
      body: new Uint8Array(request.body),
      signal: AbortSignal.timeout(this.timeoutMs * 3),
    });
    return { status: response.status, contentType: response.headers.get('content-type') ?? 'application/json', body: await response.text() };
  }

  /**
   * Reads the upstream body as bytes. Fastify sends the buffer as-is, so a binary artifact survives
   * the proxy exactly; `forward` would decode it as UTF-8 and corrupt every non-text byte.
   */
  async forwardRaw(request: BffForwardRequest): Promise<BffRawResponse> {
    const response = await this.fetchImpl(new URL(request.path, this.baseUrl), {
      method: request.method,
      headers: { ...request.headers, authorization: `Bearer ${this.token}` },
      ...(request.body === undefined ? {} : { body: request.body }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const headers: Record<string, string> = {};
    for (const name of ['content-type', 'content-length', 'x-asset-sha256', 'x-asset-version', 'content-disposition']) {
      const value = response.headers.get(name);
      if (value !== null) headers[name] = value;
    }
    return {
      status: response.status,
      contentType: response.headers.get('content-type') ?? 'application/octet-stream',
      headers,
      body: new Uint8Array(await response.arrayBuffer()),
    };
  }

  async stream(request: BffForwardRequest): Promise<BffStreamResponse> {
    // No timeout and no buffering: an event stream stays open for as long as the tab does.
    const response = await this.fetchImpl(new URL(request.path, this.baseUrl), {
      method: request.method,
      headers: { ...request.headers, authorization: `Bearer ${this.token}`, accept: 'text/event-stream' },
    });
    return {
      status: response.status,
      headers: { 'content-type': response.headers.get('content-type') ?? 'text/event-stream' },
      body: response.body,
    };
  }
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Removes every configured secret from an upstream response before it reaches the browser. */
export function redactSecrets(value: unknown, secrets: readonly string[]): unknown {
  const usable = secrets.filter(secret => secret.length >= 4).sort((left, right) => right.length - left.length);
  if (!usable.length || value === null || value === undefined) return value;
  const compiled = usable.map(secret => ({ secret, re: new RegExp(escapeRegExp(secret), 'g') }));
  const containsAny = (text: string): boolean => {
    for (const { secret } of compiled) {
      if (text.includes(secret)) return true;
    }
    return false;
  };
  const redactText = (text: string): string => {
    if (!containsAny(text)) return text;
    let current = text;
    for (const { re } of compiled) current = current.replace(re, '[redacted]');
    return current;
  };
  if (typeof value === 'string') return redactText(value);
  // Fast check on serialized JSON: if none of the secrets appear anywhere in the tree, return `value` untouched with zero cloning!
  try {
    const raw = JSON.stringify(value);
    if (typeof raw === 'string' && !containsAny(raw)) return value;
  } catch {
    /* fall through to recursive walk */
  }
  const walk = (input: unknown): unknown => {
    if (typeof input === 'string') return redactText(input);
    if (Array.isArray(input)) return input.map(walk);
    if (input && typeof input === 'object') {
      return Object.fromEntries(Object.entries(input).map(([key, item]) => [redactText(key), walk(item)]));
    }
    return input;
  };
  return walk(value);
}