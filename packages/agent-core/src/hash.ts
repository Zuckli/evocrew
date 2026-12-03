import { createHash } from 'node:crypto';

/** sha256 hex. The core owns its digest discipline; it does not import the product's. */
export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Canonical JSON: object keys sorted, `undefined` dropped. Arrays keep order. */
export function canonical(value: unknown): string {
  const walk = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(walk);
    if (input && typeof input === 'object') {
      const source = input as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(source).sort()) {
        const next = source[key];
        if (next !== undefined) out[key] = walk(next);
      }
      return out;
    }
    return input;
  };
  return JSON.stringify(walk(value));
}

export function digestOf(value: unknown): string {
  return sha256(canonical(value));
}

/** Digest as it appears in reports: `sha256:<16 hex>`. */
export function shortDigest(value: unknown): string {
  return `sha256:${digestOf(value).slice(0, 16)}`;
}