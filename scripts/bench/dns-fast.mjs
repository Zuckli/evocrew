/**
 * Fast public DNS preload (`NODE_OPTIONS="--import .../dns-fast.mjs"`).
 *
 * Prevents Node's `fetch` / `undici` (`dns.lookup`) from stalling 10-30s when
 * macOS `mDNSResponder` has unreachable corporate VPN resolvers ahead of public DNS.
 * Loopback / IP literals / `.local` pass straight through to OS `dns.lookup`.
 */
import dns from 'node:dns';
import net from 'node:net';

const PUBLIC_DNS = (process.env.BENCH_DNS_SERVERS ?? '223.5.5.5,119.29.29.29,8.8.8.8')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

const resolver = new dns.Resolver({ timeout: 2500, tries: 2 });
resolver.setServers(PUBLIC_DNS);

const cache = new Map();
const CACHE_TTL_MS = 5 * 60 * 1000;
const origLookup = dns.lookup.bind(dns);

function shouldBypass(hostname) {
  if (!hostname || typeof hostname !== 'string') return true;
  const h = hostname.toLowerCase();
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal') || net.isIP(h) !== 0) {
    return true;
  }
  return false;
}

function resolveIPv4Cached(hostname, cb) {
  const now = Date.now();
  const hit = cache.get(hostname);
  if (hit && hit.expiresAt > now && hit.addrs.length > 0) {
    cb(null, hit.addrs);
    return;
  }
  resolver.resolve4(hostname, (err, addrs) => {
    if (!err && Array.isArray(addrs) && addrs.length > 0) {
      cache.set(hostname, { addrs, expiresAt: now + CACHE_TTL_MS });
      cb(null, addrs);
      return;
    }
    cb(err ?? new Error(`ENOTFOUND ${hostname}`), null);
  });
}

dns.lookup = function patchedLookup(hostname, options, callback) {
  let opts = options;
  let cb = callback;
  if (typeof options === 'function') {
    cb = options;
    opts = {};
  } else if (typeof options === 'number') {
    opts = { family: options };
  } else {
    opts = options ?? {};
  }

  if (typeof cb !== 'function' || shouldBypass(hostname) || opts.family === 6) {
    return origLookup(hostname, options, callback);
  }

  resolveIPv4Cached(hostname, (err, addrs) => {
    if (err || !addrs || addrs.length === 0) {
      origLookup(hostname, opts, cb);
      return;
    }
    if (opts.all) {
      cb(
        null,
        addrs.map(address => ({ address, family: 4 })),
      );
    } else {
      cb(null, addrs[0], 4);
    }
  });
};
