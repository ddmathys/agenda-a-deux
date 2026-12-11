/**
 * OAuth 2.1 du serveur MCP : briques pures (sans Firebase, testables avec node --test).
 *
 * Le serveur MCP d'Agenda à deux est son propre serveur d'autorisation (spéc. MCP
 * « Authorization ») : ChatGPT et Claude lisent les métadonnées, s'enregistrent (DCR,
 * RFC 7591), envoient la personne sur /mcp/authorize (connexion Firebase + accord),
 * puis échangent le code contre un jeton d'accès (PKCE S256 obligatoire).
 * Repris du serveur MCP de Carnet.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const OAUTH_SCOPE = 'agenda';
export const ACCESS_TTL_S = 3600; // 1 h
export const REFRESH_TTL_MS = 60 * 24 * 3600_000; // 60 jours, renouvelé à chaque usage
export const CODE_TTL_MS = 5 * 60_000;

const b64u = (b) => Buffer.from(b).toString('base64url');
export const sha256hex = (s) => createHash('sha256').update(s).digest('hex');

/** PKCE S256 : BASE64URL(SHA256(verifier)) == challenge. */
export function pkceOk(verifier, challenge) {
  if (typeof verifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  if (typeof challenge !== 'string') return false;
  const got = Buffer.from(b64u(createHash('sha256').update(verifier).digest()));
  const want = Buffer.from(challenge);
  return got.length === want.length && timingSafeEqual(got, want);
}

// Hôtes autorisés pour les adresses de retour. L'enregistrement est ouvert à tous :
// sans cette liste, n'importe qui pourrait enregistrer un « client » qui renvoie
// le code vers son site et hameçonner avec une vraie page de connexion.
export const REDIRECT_HOSTS = ['chatgpt.com', 'platform.openai.com', 'claude.ai', 'claude.com', 'localhost', '127.0.0.1'];

/** Adresse de retour acceptable : https sur un hôte autorisé (http seulement en local). */
export function redirectAllowed(uri, hosts = REDIRECT_HOSTS) {
  if (typeof uri !== 'string' || uri.length > 500) return false;
  let u;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.hash || u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  const local = host === 'localhost' || host === '127.0.0.1';
  if (u.protocol !== 'https:' && !(local && u.protocol === 'http:')) return false;
  return hosts.includes(host);
}

// --- Jeton d'accès : signé (HMAC), lié à une autorisation révocable ---

const atKey = (secret) => createHash('sha256').update(`agenda-mcp-oauth-at:${secret}`).digest();

export function signAccess(c, secret, now = Date.now()) {
  const body = b64u(JSON.stringify({ typ: 'at', ...c, exp: Math.floor(now / 1000) + ACCESS_TTL_S }));
  const sig = b64u(createHmac('sha256', atKey(secret)).update(body).digest());
  return `${body}.${sig}`;
}

/** Contenu d'un jeton valide pour cette ressource, sinon null.
 *  Ne vérifie PAS que l'autorisation existe encore (lecture Firestore faite par l'appelant). */
export function readAccess(token, secret, aud, now = Date.now()) {
  const [body, sig, extra] = String(token).split('.');
  if (!body || !sig || extra !== undefined) return null;
  const want = createHmac('sha256', atKey(secret)).update(body).digest();
  const got = Buffer.from(sig, 'base64url');
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (p.typ !== 'at' || typeof p.uid !== 'string' || typeof p.gid !== 'string') return null;
    if (typeof p.exp !== 'number' || p.exp * 1000 < now) return null;
    if (!sameResource(p.aud, aud)) return null;
    return p;
  } catch {
    return null;
  }
}

/** Compare deux adresses de ressource en ignorant une barre finale. */
export function sameResource(a, b) {
  return typeof a === 'string' && a.replace(/\/$/, '') === b.replace(/\/$/, '');
}

// --- Métadonnées (RFC 9728 et RFC 8414) ---

export function protectedResourceMetadata(origin) {
  return {
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    scopes_supported: [OAUTH_SCOPE],
    bearer_methods_supported: ['header'],
    resource_name: 'Agenda à deux',
  };
}

export function authServerMetadata(origin) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/mcp/authorize`,
    token_endpoint: `${origin}/mcp/token`,
    registration_endpoint: `${origin}/mcp/register`,
    revocation_endpoint: `${origin}/mcp/revoke`,
    scopes_supported: [OAUTH_SCOPE],
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    authorization_response_iss_parameter_supported: true,
  };
}

/** En-tête WWW-Authenticate d'une réponse 401 du point MCP. */
export function wwwAuthenticate(origin, error) {
  const parts = [`resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`, `scope="${OAUTH_SCOPE}"`];
  if (error) parts.unshift(`error="${error}"`);
  return `Bearer ${parts.join(', ')}`;
}

/** Ajoute des paramètres à une adresse de retour déjà validée. */
export function withParams(uri, params) {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') u.searchParams.set(k, v);
  return u.toString();
}

export const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
