import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { Actor } from '@harness/contracts';

export const BFF_SESSION_TTL_SECONDS = 900;
export const BFF_SESSION_HEADER = 'x-bff-session';

const tokenPayloadSchema = z.object({
  v: z.literal(1),
  tenant: z.string().min(1),
  actor_id: z.string().min(1),
  projects: z.array(z.string().min(1)),
  can_approve: z.boolean(),
  role: z.enum(['user', 'operator']),
  iat: z.number().int().nonnegative(),
  exp: z.number().int().positive(),
}).strict();

export type BffTokenPayload = z.infer<typeof tokenPayloadSchema>;

export interface BffSession { token: string; expires_at: string; actor: Actor }

/** Minimal fail-closed tenant map: workspace slug -> harness tenant. Never accepts `*`. */
export function parseTenantMap(value: string | undefined): Readonly<Record<string, string>> {
  const raw = (value ?? '').trim() || 'probe-lab:demo';
  const entries: Record<string, string> = {};
  if (raw.startsWith('{')) {
    const parsed = z.record(z.string().min(1), z.string().min(1)).parse(JSON.parse(raw));
    for (const [slug, tenant] of Object.entries(parsed)) {
      if (slug === '*' || tenant === '*') throw new Error('BFF_TENANT_MAP must not contain wildcard entries');
      entries[slug] = tenant;
    }
    return entries;
  }
  for (const pair of raw.split(',')) {
    const parts = pair.trim().split(':');
    if (parts.length !== 2 || !parts[0] || !parts[1]) throw new Error('BFF_TENANT_MAP must use slug:tenant pairs');
    const [slug, tenant] = parts as [string, string];
    if (slug === '*' || tenant === '*') throw new Error('BFF_TENANT_MAP must not contain wildcard entries');
    entries[slug] = tenant;
  }
  return entries;
}

export function requireSigningKey(value: string | undefined): string {
  if (!value || value.trim().length < 16) throw new Error('BFF_SIGNING_KEY is required (min 16 chars)');
  return value;
}

const base64url = (input: Buffer): string => input.toString('base64url');

export function signSession(actor: Actor, signingKey: string, ttlSeconds: number, nowMs = Date.now()): BffSession {
  if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0) throw new Error('BFF session TTL must be a positive integer');
  const iat = Math.floor(nowMs / 1000);
  const payload: BffTokenPayload = {
    v: 1,
    tenant: actor.tenant,
    actor_id: actor.id,
    projects: [...actor.projects],
    can_approve: actor.canApprove,
    role: actor.role === 'operator' ? 'operator' : 'user',
    iat,
    exp: iat + ttlSeconds,
  };
  const body = base64url(Buffer.from(JSON.stringify(payload)));
  const signature = base64url(createHmac('sha256', signingKey).update(`bff1.${body}`).digest());
  return { token: `bff1.${body}.${signature}`, expires_at: new Date(payload.exp * 1000).toISOString(), actor };
}

export function verifySession(token: string, signingKey: string, nowMs = Date.now()): BffTokenPayload | null {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'bff1') return null;
  const [, body, signature] = parts as [string, string, string];
  if (!body || !signature) return null;
  const expected = createHmac('sha256', signingKey).update(`bff1.${body}`).digest();
  let supplied: Buffer;
  try {
    supplied = Buffer.from(signature, 'base64url');
  } catch {
    return null;
  }
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return null;
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  const parsed = tokenPayloadSchema.safeParse(decoded);
  if (!parsed.success) return null;
  if (parsed.data.exp * 1000 <= nowMs) return null;
  return parsed.data;
}

export function payloadToActor(payload: BffTokenPayload): Actor {
  return {
    tenant: payload.tenant,
    id: payload.actor_id,
    role: payload.role,
    projects: payload.projects,
    canApprove: payload.can_approve,
  };
}

export function isSameOrigin(origin: string | undefined, host: string | undefined, protocol: string, allowed: readonly string[]): boolean {
  if (!origin) return false;
  if (allowed.includes(origin)) return true;
  if (!host) return false;
  try {
    const parsed = new URL(origin);
    return parsed.host === host && parsed.protocol === `${protocol}:`;
  } catch {
    return false;
  }
}

export function cookieValue(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() !== name) continue;
    const value = part.slice(index + 1).trim();
    if (value) return value;
  }
  return null;
}