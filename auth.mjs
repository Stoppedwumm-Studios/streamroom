import {createHash, timingSafeEqual, createPublicKey, verify} from 'node:crypto';

const hash = s => createHash('sha256').update(s).digest();
const profile = (mode, issuer, subject, name) => ({id:hash(JSON.stringify([mode,issuer,subject])).toString('hex'),name,mode});
const decode = s => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));

export function createAuth(env = process.env, fetchKeys = globalThis.fetch) {
  const mode = env.AUTH_MODE || 'basic'; // preserve existing installations
  if (!['basic', 'cloudflare', 'none'].includes(mode)) throw Error('Invalid AUTH_MODE');
  if (mode === 'none') {
    if (!['127.0.0.1', '::1'].includes(env.HOST || '127.0.0.1')) throw Error('AUTH_MODE=none requires a loopback HOST');
    console.warn('WARNING: AUTH_MODE=none trusts the upstream proxy completely.');
    return {mode, check:async()=>({ok:true,reason:'anonymous'}), authorized: async () => true};
  }
  if (mode === 'basic') {
    const users = JSON.parse(env.USERS_JSON || '{}');
    if (!users || typeof users !== 'object' || Array.isArray(users) || !Object.keys(users).length || Object.entries(users).some(([u,p]) => !u || u.includes(':') || typeof p !== 'string' || p.length < 12 || p === 'REPLACE_WITH_A_LONG_RANDOM_PASSWORD')) throw Error('Set USERS_JSON to at least one username and a unique password of 12+ characters.');
    async function check(req) {
      const denied={ok:false,reason:'invalid_credentials'};
      const a = req.headers.authorization || '';
      if (!a.startsWith('Basic ')) return denied;
      const s = Buffer.from(a.slice(6), 'base64').toString();
      const i = s.indexOf(':');
      if (i < 0) return denied;
      const u = s.slice(0,i), p = s.slice(i+1);
      return Object.hasOwn(users,u) && timingSafeEqual(hash(p),hash(users[u])) ? {ok:true,reason:'verified',profile:profile(mode,'local',u,u)} : denied;
    }
    return {mode,check,authorized:async req=>(await check(req)).ok};
  }
  const team = (env.CF_ACCESS_TEAM_DOMAIN || '').trim().replace(/^https:\/\//, '').replace(/\/$/, '').toLowerCase();
  const aud = (env.CF_ACCESS_AUD || '').trim();
  if (!/^[a-z0-9][a-z0-9-]*\.cloudflareaccess\.com$/.test(team) || !aud || /\s/.test(aud)) throw Error('Set CF_ACCESS_TEAM_DOMAIN to your team.cloudflareaccess.com and CF_ACCESS_AUD to your application audience tag.');
  const issuer = `https://${team}`;
  const endpoint = new URL('/cdn-cgi/access/certs', issuer);
  let keys = new Map(), expires = 0, lastAttempt = 0, inFlight;
  async function refresh() {
    if (inFlight) return inFlight;
    if (Date.now() - lastAttempt < 30_000) return;
    lastAttempt = Date.now();
    inFlight = (async () => {
      const r = await fetchKeys(endpoint, {redirect:'error', signal:AbortSignal.timeout(5000), headers:{Accept:'application/json'}});
      if (!r.ok) throw Error('Access keys HTTP ' + r.status);
      const doc = await r.json();
      const next = new Map();
      for (const jwk of doc.keys || []) {
        if (jwk.kty !== 'RSA' || typeof jwk.kid !== 'string' || (jwk.alg && jwk.alg !== 'RS256') || (jwk.use && jwk.use !== 'sig')) continue;
        next.set(jwk.kid, createPublicKey({key:jwk, format:'jwk'}));
      }
      if (!next.size) throw Error('No Access signing keys');
      keys = next;
      expires = Date.now() + 300_000;
    })();
    try { await inFlight; } finally { inFlight = undefined; }
  }
  // Prefer the origin assertion. Optionally accept a signed application cookie
  // if the proxy does not forward the header. Never accept an unsigned identity.
  const allowCookie = env.CF_ACCESS_COOKIE_FALLBACK === 'true';
  async function check(req) {
    const fail = reason => ({ok:false, reason});
    const assertion = req.headers['cf-access-jwt-assertion'];
    let jwt = assertion;
    let source = 'header';
    if (jwt === undefined && allowCookie) {
      const cookies = (req.headers.cookie || '').split(';').map(x => x.trim());
      const matches = cookies.filter(x => x.startsWith('CF_Authorization='));
      if (matches.length > 1) return fail('multiple_access_cookies');
      jwt = matches[0]?.slice('CF_Authorization='.length);
      source = 'cookie';
    }
    if (jwt === undefined) return fail('missing_access_token');
    if (typeof jwt !== 'string' || jwt.length > 16384) return fail('malformed_access_token');
    const parts = jwt.split('.');
    if (parts.length !== 3 || parts.some(p => !/^[A-Za-z0-9_-]+$/.test(p))) return fail('malformed_access_token');
    const [h,p,s] = parts;
    let header, claims;
    try { header=decode(h); claims=decode(p); } catch { return fail('malformed_access_token'); }
    if (!header || !claims || typeof header !== 'object' || typeof claims !== 'object') return fail('malformed_access_token');
    if (header.alg !== 'RS256' || typeof header.kid !== 'string' || header.crit !== undefined) return fail('unsupported_jwt_header');
    const now = Date.now()/1000;
    if (claims.iss !== issuer) return fail('issuer_mismatch');
    if (claims.type !== 'app') return fail('not_application_token');
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!audiences.includes(aud)) return fail('audience_mismatch');
    if (!Number.isFinite(claims.exp)) return fail('invalid_expiration');
    if (claims.exp <= now) return fail('token_expired');
    if (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf > now + 30)) return fail('token_not_yet_valid');
    if (claims.iat !== undefined && (!Number.isFinite(claims.iat) || claims.iat > now + 30)) return fail('invalid_issued_at');
    try {
      if (Date.now() >= expires || !keys.has(header.kid)) await refresh();
    } catch { return fail('signing_keys_unavailable'); }
    if (Date.now() >= expires) return fail('signing_keys_unavailable');
    if (!keys.has(header.kid)) return fail('unknown_signing_key');
    try {
      if (!verify('RSA-SHA256', Buffer.from(`${h}.${p}`), keys.get(header.kid), Buffer.from(s,'base64url'))) return fail('invalid_signature');
    } catch { return fail('invalid_signature'); }
    const result={ok:true,reason:'verified',source};
    // Cloudflare's signed subject is stable across browser sessions. Never use an
    // unverified email header or assign a profile to a service token without a subject.
    if (typeof claims.sub === 'string' && claims.sub.trim() && claims.sub.length <= 512) {
      const name=typeof claims.email==='string' && claims.email.length<=320 && claims.email.trim()?claims.email:'Cloudflare viewer';
      result.profile=profile(mode,issuer,claims.sub,name);
    }
    return result;
  }
  return {mode, check, authorized: async req => (await check(req)).ok, cookieFallback:allowCookie};
}
