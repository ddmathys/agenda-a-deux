/**
 * Serveur MCP d'Agenda à deux : ChatGPT, Claude… lisent et remplissent l'agenda du couple.
 *
 * Adresse : https://agenda-a-deux-dm.web.app/mcp (Firebase Hosting → cette fonction).
 * - OAuth 2.1 (DCR + PKCE) : on se connecte UNE fois depuis l'assistant ; le jeton de
 *   rafraîchissement (60 jours, renouvelé à chaque usage) évite de se reconnecter.
 * - MCP « streamable HTTP » sans état, JSON-RPC écrit à la main (comme Carnet).
 *
 * Collections (Admin SDK seulement, aucune règle client → inaccessibles depuis l'app) :
 *   mcpClients/{clientId}        assistants enregistrés : nom, adresses de retour
 *   mcpAuthCodes/{sha256(code)}  codes d'autorisation, 5 min, usage unique
 *   mcpGrants/{grantId}          accès accordés ; supprimer le document coupe l'accès
 */
import { onRequest } from 'firebase-functions/v2/https';
import { defineSecret } from 'firebase-functions/params';
import { logger } from 'firebase-functions';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore, FieldValue, Timestamp } from 'firebase-admin/firestore';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  ACCESS_TTL_S, CODE_TTL_MS, OAUTH_SCOPE, REFRESH_TTL_MS, authServerMetadata, escapeHtml, pkceOk,
  protectedResourceMetadata, readAccess, redirectAllowed, sameResource, sha256hex, signAccess, withParams, wwwAuthenticate,
} from './oauth_core.js';
import { TZ, todayZurich } from './lib.js';
import { buildEvents, buildTask, deleteEvents, listDeadlines, listTasks, patchEvents, patchTask, viewAgenda } from './mcp_tools.js';

// Le secret des jetons d'accès est dérivé de la clé privée VAPID (déjà dans Secret Manager),
// avec un préfixe propre au MCP (voir oauth_core.js atKey).
const VAPID_PRIVATE = defineSecret('VAPID_PRIVATE_KEY');
const ORIGIN = 'https://agenda-a-deux-dm.web.app';
const RESOURCE = `${ORIGIN}/mcp`;
const SERVER_VERSION = '1.0.0';
const SUPPORTED_PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const FIREBASE_WEB = {
  apiKey: 'AIzaSyAmCaRI1nn1T8lES15mn8pZ1VDn807SSEM',
  authDomain: 'agenda-a-deux-dm.firebaseapp.com',
  projectId: 'agenda-a-deux-dm',
  appId: '1:25025576617:web:3abe1468a895a61e4b73b8',
};

const db = () => getFirestore();
const clients = () => db().collection('mcpClients');
const codes = () => db().collection('mcpAuthCodes');
const grants = () => db().collection('mcpGrants');
const secret = () => VAPID_PRIVATE.value().trim();

// --- Outils ---

const POUR = { type: 'string', description: '« moi » (par défaut), « autre » ou le prénom de l’autre, ou « nous » pour les deux.' };
const NOT_OPEN = { openWorldHint: false };

export const TOOLS = [
  {
    name: 'agenda_voir',
    title: 'Voir l’agenda',
    description: 'Rendez-vous, vacances, anniversaires et tâches datées du couple entre deux dates (incluses), regroupés par jour, avec leur id. '
      + 'Sans dates : les 14 prochains jours. Pour « le prochain voyage » ou « quand est l’anniversaire de X » : longue période (12 mois) avec type ou recherche. '
      + 'Toujours l’appeler avant de modifier ou supprimer, pour avoir l’id.',
    inputSchema: {
      type: 'object',
      properties: {
        du: { type: 'string', description: 'Premier jour, AAAA-MM-JJ (défaut : aujourd’hui)' },
        au: { type: 'string', description: 'Dernier jour, AAAA-MM-JJ (défaut : du + 13 jours ; max 400 jours)' },
        recherche: { type: 'string', description: 'Mot à chercher dans le titre ou le lieu (sans accent ni majuscule nécessaires)' },
        type: { type: 'string', enum: ['tout', 'rendez-vous', 'vacances', 'anniversaires'] },
      },
    },
    annotations: { readOnlyHint: true, ...NOT_OPEN },
  },
  {
    name: 'agenda_ajouter',
    title: 'Ajouter à l’agenda',
    description: 'Ajoute un rendez-vous (avec heure, lieu, rappel, répétition), des vacances (du … au …) ou un anniversaire (revient chaque année) dans l’agenda partagé. '
      + 'L’autre personne est prévenue par notification si c’est pour elle ou pour « nous ». Les dates sont en heure suisse. '
      + 'Un doublon exact (même titre, date et heure) n’est pas recréé.',
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['rendez-vous', 'vacances', 'anniversaire'], description: 'Défaut : rendez-vous' },
        titre: { type: 'string', description: 'Ex. « Dentiste », « Souper chez Paul », « Crète » ; pour un anniversaire : le prénom' },
        date: { type: 'string', description: 'AAAA-MM-JJ. Vacances : premier jour. Anniversaire : date de naissance (MM-JJ si l’année est inconnue).' },
        heure: { type: 'string', description: 'HH:MM, facultatif (sans heure = toute la journée)' },
        heure_fin: { type: 'string', description: 'HH:MM, facultatif' },
        date_fin: { type: 'string', description: 'Vacances seulement : dernier jour inclus, AAAA-MM-JJ' },
        lieu: { type: 'string' },
        pour: POUR,
        rappel_minutes: { type: 'number', description: 'Notification X minutes avant (défaut 60 ; 0 = aucune ; 1440 = la veille)' },
        repeter: { type: 'string', enum: ['non', 'jour', 'semaine', 'mois'], description: 'Rendez-vous qui se répète (défaut : non)' },
        jusqu_au: { type: 'string', description: 'Fin de la répétition, AAAA-MM-JJ (défaut : 1 mois / 3 mois / 1 an)' },
      },
      required: ['titre', 'date'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, ...NOT_OPEN },
  },
  {
    name: 'agenda_modifier',
    title: 'Modifier un rendez-vous',
    description: 'Change un rendez-vous, des vacances ou un anniversaire (id donné par agenda_voir). Ne passer que les champs à changer ; '
      + 'heure vide ("") = toute la journée. toute_la_serie : même changement sur toutes les dates d’un rendez-vous qui se répète (sauf la date).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        titre: { type: 'string' },
        date: { type: 'string', description: 'AAAA-MM-JJ' },
        heure: { type: 'string', description: 'HH:MM ou "" pour toute la journée' },
        heure_fin: { type: 'string', description: 'HH:MM ou ""' },
        date_fin: { type: 'string', description: 'Vacances : dernier jour, AAAA-MM-JJ' },
        lieu: { type: 'string' },
        pour: POUR,
        rappel_minutes: { type: 'number' },
        toute_la_serie: { type: 'boolean' },
      },
      required: ['id'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, ...NOT_OPEN },
  },
  {
    name: 'agenda_supprimer',
    title: 'Supprimer un rendez-vous',
    description: 'Supprime un rendez-vous, des vacances ou un anniversaire (id donné par agenda_voir). Demander confirmation à la personne avant. '
      + 'Pour un rendez-vous qui se répète : portee celui_ci (défaut), suivants, ou serie (toutes les dates).',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, portee: { type: 'string', enum: ['celui_ci', 'suivants', 'serie'] } },
      required: ['id'],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, ...NOT_OPEN },
  },
  {
    name: 'agenda_taches',
    title: 'Voir les tâches',
    description: 'Liste des tâches du couple (à faire par défaut, ou faites, ou toutes), avec échéance, personne, liste et id.',
    inputSchema: {
      type: 'object',
      properties: {
        etat: { type: 'string', enum: ['a_faire', 'faites', 'toutes'] },
        recherche: { type: 'string' },
        liste: { type: 'string', description: 'Nom de liste (Maison, Courses, Enfants, Admin & papiers…)' },
      },
    },
    annotations: { readOnlyHint: true, ...NOT_OPEN },
  },
  {
    name: 'agenda_ajouter_tache',
    title: 'Ajouter une tâche',
    description: 'Ajoute une tâche (à faire), avec échéance et heure facultatives. Pour plusieurs courses, appeler une fois par article.',
    inputSchema: {
      type: 'object',
      properties: {
        titre: { type: 'string' },
        echeance: { type: 'string', description: 'AAAA-MM-JJ, facultatif' },
        heure: { type: 'string', description: 'HH:MM, facultatif (rappel à cette heure)' },
        pour: POUR,
        liste: { type: 'string', description: 'Maison (défaut), Courses, Enfants, Admin & papiers…' },
      },
      required: ['titre'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, ...NOT_OPEN },
  },
  {
    name: 'agenda_modifier_tache',
    title: 'Cocher ou modifier une tâche',
    description: 'Coche une tâche (faite: true), la remet à faire (faite: false), la modifie, ou la supprime (supprimer: true, après confirmation). id donné par agenda_taches ou agenda_voir.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        faite: { type: 'boolean' },
        titre: { type: 'string' },
        echeance: { type: 'string', description: 'AAAA-MM-JJ ou "" pour sans date' },
        heure: { type: 'string' },
        pour: POUR,
        liste: { type: 'string' },
        supprimer: { type: 'boolean' },
      },
      required: ['id'],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, ...NOT_OPEN },
  },
  {
    name: 'agenda_echeances',
    title: 'Abonnements et contrats',
    description: 'Échéances du foyer (abonnements, assurances, contrats, entretien, papiers) : prochaine date, montant, date limite pour résilier. Lecture seule.',
    inputSchema: { type: 'object', properties: { mois: { type: 'number', description: 'Combien de mois à l’avance (défaut 12)' } } },
    annotations: { readOnlyHint: true, ...NOT_OPEN },
  },
];

const INSTRUCTIONS = 'Agenda à deux est l’agenda partagé d’un couple (Suisse, heure de Zurich) : rendez-vous, vacances, anniversaires, tâches et échéances. '
  + 'Le compte est déjà connecté. Pour savoir ce qui est prévu : agenda_voir (ou agenda_taches). Pour ajouter : agenda_ajouter (rendez-vous, vacances, anniversaire) '
  + 'ou agenda_ajouter_tache. Pour changer ou supprimer, appeler d’abord agenda_voir pour obtenir l’id, puis agenda_modifier / agenda_supprimer '
  + '(confirmer avec la personne avant de supprimer). « pour » : moi, l’autre (par son prénom) ou nous. Répondre en français, dates en toutes lettres. '
  + 'Ne jamais inventer de rendez-vous : toujours lire avec les outils.';

/** Agenda du foyer de la personne connectée. */
export async function loadContext(uid) {
  const u = await db().collection('users').doc(uid).get();
  const hid = u.get('hid');
  if (!hid) return null;
  const h = db().collection('households').doc(hid);
  const [hs, ev, tk, dl] = await Promise.all([h.get(), h.collection('events').get(), h.collection('tasks').get(), h.collection('deadlines').get()]);
  const house = hs.data();
  if (!house || !(house.members ?? []).includes(uid)) return null;
  const now = new Date();
  return {
    ref: h,
    uid,
    partner: (house.members ?? []).find((m) => m !== uid) ?? null,
    people: house.people ?? {},
    lists: house.lists ?? [{ id: 'maison', name: 'Maison' }, { id: 'courses', name: 'Courses' }, { id: 'enfants', name: 'Enfants' }, { id: 'admin', name: 'Admin & papiers' }],
    today: todayZurich(now),
    now: new Intl.DateTimeFormat('fr-CH', { timeZone: TZ, hour: '2-digit', minute: '2-digit' }).format(now),
    events: ev.docs.map((d) => ({ id: d.id, ...d.data() })),
    tasks: tk.docs.map((d) => ({ id: d.id, ...d.data() })),
    deadlines: dl.docs.map((d) => ({ id: d.id, ...d.data() })),
  };
}

const textResult = (r) => ({ content: [{ type: 'text', text: r.text }], isError: !r.ok });

/** Exécute un outil pour la personne uid (source : 'mcp' ou 'whatsapp', notée sur les fiches créées). */
export async function callTool(name, a, uid, source = 'mcp') {
  if (!TOOLS.some((t) => t.name === name)) return { content: [{ type: 'text', text: `Outil inconnu : ${name}` }], isError: true };
  const ctx = await loadContext(uid);
  if (!ctx) {
    return textResult({ ok: false, text: 'Ce compte n’a pas encore d’agenda : ouvre d’abord https://agenda-a-deux-dm.web.app pour créer votre agenda ou rejoindre celui de ta moitié, avec le même compte.' });
  }
  const meta = { createdBy: uid, createdAt: FieldValue.serverTimestamp(), source };
  switch (name) {
    case 'agenda_voir':
      return textResult({ ok: true, text: viewAgenda(a, ctx) });
    case 'agenda_taches':
      return textResult({ ok: true, text: listTasks(a, ctx) });
    case 'agenda_echeances':
      return textResult({ ok: true, text: listDeadlines(a, ctx) });
    case 'agenda_ajouter': {
      const r = buildEvents(a, ctx);
      if (r.ok && r.docs.length) {
        const col = ctx.ref.collection('events');
        const seriesId = r.series ? col.doc().id : null;
        const batch = db().batch();
        const ids = [];
        for (const d of r.docs) {
          const ref = col.doc();
          ids.push(ref.id);
          batch.set(ref, { ...d, ...(seriesId ? { seriesId } : {}), ...meta });
        }
        await batch.commit();
        r.text += ids.length === 1 ? ` (id: ${ids[0]})` : ` (id de la première date : ${ids[0]})`;
      }
      return textResult(r);
    }
    case 'agenda_modifier': {
      const r = patchEvents(a, ctx);
      if (r.ok) {
        const batch = db().batch();
        for (const id of r.ids) batch.update(ctx.ref.collection('events').doc(id), r.patch);
        await batch.commit();
      }
      return textResult(r);
    }
    case 'agenda_supprimer': {
      const r = deleteEvents(a, ctx);
      if (r.ok) {
        const batch = db().batch();
        for (const id of r.ids) batch.delete(ctx.ref.collection('events').doc(id));
        await batch.commit();
      }
      return textResult(r);
    }
    case 'agenda_ajouter_tache': {
      const r = buildTask(a, ctx);
      if (r.ok && r.doc) {
        const ref = await ctx.ref.collection('tasks').add({ ...r.doc, done: false, doneOn: null, ...meta });
        r.text += ` (id: ${ref.id})`;
      }
      return textResult(r);
    }
    case 'agenda_modifier_tache': {
      const r = patchTask(a, ctx);
      if (r.ok) {
        const ref = ctx.ref.collection('tasks').doc(a.id);
        if (r.remove) await ref.delete();
        else await ref.update(r.patch);
      }
      return textResult(r);
    }
  }
}

// --- JSON-RPC (MCP) ---

const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

async function rpc(m, uid) {
  const ok = (result) => ({ jsonrpc: '2.0', id: m.id, result });
  switch (m.method) {
    case 'initialize': {
      const asked = m.params?.protocolVersion;
      return ok({
        protocolVersion: SUPPORTED_PROTOCOLS.includes(asked) ? asked : SUPPORTED_PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: {
          name: 'agenda-a-deux',
          title: 'Agenda à deux',
          version: SERVER_VERSION,
          websiteUrl: ORIGIN,
          icons: [
            { src: `${ORIGIN}/icon-512.png`, mimeType: 'image/png', sizes: ['512x512'] },
            { src: `${ORIGIN}/icon-192.png`, mimeType: 'image/png', sizes: ['192x192'] },
          ],
        },
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: TOOLS });
    case 'resources/list':
      return ok({ resources: [] });
    case 'prompts/list':
      return ok({ prompts: [] });
    case 'tools/call': {
      const name = String(m.params?.name ?? '');
      const args = m.params?.arguments && typeof m.params.arguments === 'object' ? m.params.arguments : {};
      try {
        const result = await callTool(name, args, uid);
        logger.info('mcp tool', { name, uid, ok: !result.isError });
        return ok(result);
      } catch (e) {
        logger.error('mcp tool failed', { name, uid, err: String(e?.stack ?? e) });
        return ok({ content: [{ type: 'text', text: 'Erreur du serveur Agenda à deux, réessaie dans un moment.' }], isError: true });
      }
    }
    default:
      return rpcError(m.id, -32601, `Méthode inconnue : ${m.method}`);
  }
}

/** Utilisateur du jeton Bearer, ou null après une réponse 401 conforme. */
async function requireUser(req, res) {
  const h = req.get('authorization') ?? '';
  const token = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  const deny = (withError) => {
    res.set('WWW-Authenticate', wwwAuthenticate(ORIGIN, withError ? 'invalid_token' : undefined));
    res.status(401).json({ error: withError ? 'invalid_token' : 'unauthorized' });
    return null;
  };
  if (!token) return deny(false);
  const claims = readAccess(token, secret(), RESOURCE);
  if (!claims) return deny(true);
  // Accès retiré (déconnexion, rafraîchissement rejoué) → refus immédiat.
  const g = await grants().doc(claims.gid).get();
  if (!g.exists || g.get('uid') !== claims.uid) return deny(true);
  return claims.uid;
}

async function mcpEndpoint(req, res) {
  if (req.method === 'GET') {
    // Certains hôtes sondent en GET : 401 + WWW-Authenticate sans jeton, sinon pas de flux SSE (sans état).
    if (!(await requireUser(req, res))) return;
    res.set('Allow', 'POST');
    return res.status(405).json({ error: 'Utilise POST (MCP streamable HTTP).' });
  }
  if (req.method === 'DELETE') return res.status(405).end();
  if (req.method !== 'POST') return res.status(405).end();
  const uid = await requireUser(req, res);
  if (!uid) return;
  let body = req.body;
  if (typeof body === 'string' || Buffer.isBuffer(body)) {
    try {
      body = JSON.parse(body.toString());
    } catch {
      return res.status(400).json(rpcError(null, -32700, 'JSON invalide'));
    }
  }
  const batch = Array.isArray(body);
  const msgs = batch ? body : [body];
  const out = [];
  for (const m of msgs) {
    if (!m || typeof m !== 'object' || m.id === undefined || m.id === null) continue; // notification
    out.push(await rpc(m, uid));
  }
  if (!out.length) return res.status(202).end();
  res.set('Content-Type', 'application/json');
  return res.status(200).send(JSON.stringify(batch ? out : out[0]));
}

// --- OAuth : enregistrement, autorisation, jetons ---

function oauthError(res, status, error, description) {
  res.set('Cache-Control', 'no-store');
  return res.status(status).json({ error, ...(description ? { error_description: description } : {}) });
}

function formBody(req) {
  const b = req.body;
  if (typeof b === 'string') return Object.fromEntries(new URLSearchParams(b));
  if (Buffer.isBuffer(b)) return Object.fromEntries(new URLSearchParams(b.toString()));
  const out = {};
  if (b && typeof b === 'object') for (const [k, v] of Object.entries(b)) if (typeof v === 'string') out[k] = v;
  return out;
}

async function register(req, res) {
  if (req.method !== 'POST') return res.status(405).end();
  const b = req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body) ? req.body : {};
  const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris : [];
  if (!uris.length || uris.length > 5 || !uris.every((u) => redirectAllowed(u))) {
    return oauthError(res, 400, 'invalid_redirect_uri', 'Adresse de retour non autorisée pour Agenda à deux.');
  }
  const method = typeof b.token_endpoint_auth_method === 'string' ? b.token_endpoint_auth_method : 'none';
  if (!['none', 'client_secret_post', 'client_secret_basic'].includes(method)) {
    return oauthError(res, 400, 'invalid_client_metadata', 'Méthode d’authentification non prise en charge.');
  }
  const name = (typeof b.client_name === 'string' ? b.client_name : 'Assistant').trim().slice(0, 60) || 'Assistant';
  const clientId = `mcp_${randomBytes(16).toString('hex')}`;
  const clientSecret = method === 'none' ? undefined : randomBytes(32).toString('base64url');
  await clients().doc(clientId).set({
    name, redirectUris: uris, authMethod: method, secretHash: clientSecret ? sha256hex(clientSecret) : null, createdAt: FieldValue.serverTimestamp(),
  });
  res.set('Cache-Control', 'no-store');
  return res.status(201).json({
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
    client_name: name,
    redirect_uris: uris,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: method,
    scope: OAUTH_SCOPE,
  });
}

async function getClient(id) {
  if (typeof id !== 'string' || !/^mcp_[0-9a-f]{32}$/.test(id)) return null;
  const s = await clients().doc(id).get();
  if (!s.exists) return null;
  return { id, name: s.get('name') ?? 'Assistant', redirectUris: s.get('redirectUris') ?? [], authMethod: s.get('authMethod') ?? 'none', secretHash: s.get('secretHash') ?? null };
}

async function clientFromRequest(req, f) {
  let id = f.client_id;
  let sec = f.client_secret;
  const h = req.get('authorization') ?? '';
  if (h.startsWith('Basic ')) {
    const [u, p] = Buffer.from(h.slice(6), 'base64').toString().split(':');
    id = decodeURIComponent(u ?? '');
    sec = decodeURIComponent(p ?? '');
  }
  const c = await getClient(id);
  if (!c) return null;
  if (c.authMethod === 'none') return c;
  if (!sec || !c.secretHash) return null;
  const x = Buffer.from(sha256hex(sec));
  const y = Buffer.from(c.secretHash);
  return x.length === y.length && timingSafeEqual(x, y) ? c : null;
}

async function checkAuthorize(q) {
  const client = await getClient(q.client_id);
  if (!client) return { error: 'Application inconnue. Reconnecte Agenda à deux depuis ton assistant.' };
  const redirectUri = typeof q.redirect_uri === 'string' ? q.redirect_uri : '';
  if (!redirectUri || !client.redirectUris.includes(redirectUri) || !redirectAllowed(redirectUri)) return { error: 'Adresse de retour invalide.' };
  const state = typeof q.state === 'string' ? q.state.slice(0, 500) : '';
  const bad = (e) => ({ redirectError: e, to: redirectUri, state });
  if (q.response_type !== 'code') return bad('unsupported_response_type');
  const challenge = typeof q.code_challenge === 'string' ? q.code_challenge : '';
  if (q.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return bad('invalid_request');
  if (typeof q.scope === 'string' && q.scope.trim() && !q.scope.split(/\s+/).every((s) => s === OAUTH_SCOPE)) return bad('invalid_scope');
  if (q.resource !== undefined && q.resource !== '' && !sameResource(q.resource, RESOURCE)) return bad('invalid_target');
  return { ok: { client, redirectUri, state, challenge } };
}

function page(res, status, html) {
  res.set('Content-Type', 'text/html; charset=utf-8');
  res.set('Cache-Control', 'no-store');
  res.set('X-Frame-Options', 'DENY');
  res.set('Referrer-Policy', 'no-referrer');
  return res.status(status).send(html);
}

const errorPage = (res, msg) => page(res, 400, `<!doctype html><meta charset=utf-8><meta name="robots" content="noindex"><title>Agenda à deux</title><p style="font:16px system-ui;margin:40px">${escapeHtml(msg)}</p>`);

async function authorizePage(req, res) {
  const r = await checkAuthorize(req.query);
  if (r.error) return errorPage(res, r.error);
  if (r.redirectError) return res.redirect(302, withParams(r.to, { error: r.redirectError, state: r.state, iss: ORIGIN }));
  const json = (v) => JSON.stringify(v).replace(/</g, '\\u003c');
  const params = json({ client_id: r.ok.client.id, redirect_uri: r.ok.redirectUri, state: r.ok.state, code_challenge: r.ok.challenge });
  const denyUrl = json(withParams(r.ok.redirectUri, { error: 'access_denied', state: r.ok.state, iss: ORIGIN }));
  const name = escapeHtml(r.ok.client.name);
  const host = escapeHtml(new URL(r.ok.redirectUri).hostname);
  return page(res, 200, `<!DOCTYPE html><html lang="fr"><head>
<meta charset="UTF-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/><meta name="robots" content="noindex"/>
<title>Connexion · Agenda à deux</title><link rel="icon" href="/icon.svg"/>
<link href="https://fonts.googleapis.com/css2?family=Fredoka:wght@600&family=Nunito:wght@400;700&display=swap" rel="stylesheet">
<style>
body{margin:0;font:16px/1.5 Nunito,system-ui,sans-serif;background:linear-gradient(160deg,#FFF6EC,#FFF0F6 50%,#EEF6FF);color:#2A2440;display:grid;place-items:center;min-height:100vh}
.card{width:min(440px,92vw);background:#fff;border-radius:24px;padding:28px;box-shadow:0 12px 40px rgba(155,123,255,.15)}
.brand{font:600 24px Fredoka,system-ui;display:flex;align-items:center;gap:10px}.brand img{width:40px;height:40px;border-radius:12px}
.sub{color:#7A7090;font-size:14px}ul{padding-left:20px;margin:8px 0 4px;font-size:15px}
button{width:100%;font:inherit;font-weight:700;border:0;border-radius:999px;padding:13px;margin-top:8px;cursor:pointer;background:#FF8A5B;color:#fff}
button:disabled{opacity:.6}.ghost{background:transparent;color:#7A7090;border:1px solid #EADFF0}
input{width:100%;box-sizing:border-box;font:inherit;padding:11px 12px;margin-top:8px;border-radius:12px;border:1px solid #EADFF0}
.sep{text-align:center;color:#7A7090;font-size:13px;margin:12px 0 4px}a{color:#E0663A}.err{color:#D0402B;font-size:14px;min-height:1em;margin-top:8px}
</style></head><body><div class="card">
<div class="brand"><img src="/icon-192.png" alt=""/>Agenda à deux</div>
<p><b>${name}</b> demande l’accès à votre agenda.</p>
<div class="sub">Il pourra :</div>
<ul><li>voir vos rendez-vous, vacances, anniversaires, tâches et échéances</li><li>ajouter, modifier et supprimer des rendez-vous et des tâches</li></ul>
<p class="sub">Tu seras ensuite renvoyé vers <b>${host}</b>. Tu restes connecté : pas besoin de recommencer à chaque fois.</p>
<div id="login">
  <button id="google">Continuer avec Google</button>
  <div class="sep">ou avec ton e-mail</div>
  <input id="email" type="email" placeholder="Adresse e-mail" autocomplete="email"/>
  <input id="pass" type="password" placeholder="Mot de passe" autocomplete="current-password"/>
  <button id="signin">Se connecter</button>
  <p class="sub">Utilise le même compte que dans l’app.</p>
</div>
<div id="consent" style="display:none">
  <p>Connecté en tant que <b id="who"></b></p>
  <button id="allow">Autoriser</button>
  <button id="deny" class="ghost">Refuser</button>
</div>
<div id="err" class="err"></div>
</div>
<script type="module">
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js";
import { getAuth, GoogleAuthProvider, signInWithPopup, signInWithEmailAndPassword } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js";
const auth = getAuth(initializeApp(${json(FIREBASE_WEB)}));
const params = ${params};
const $ = (id) => document.getElementById(id);
let user = null;
function signedIn(cred) {
  user = cred.user;
  $("who").textContent = user.email || "ton compte";
  $("login").style.display = "none"; $("consent").style.display = "";
}
function fail(e) {
  const c = (e && e.code) || "";
  $("err").textContent = c.includes("invalid-credential") || c.includes("wrong-password") ? "E-mail ou mot de passe incorrect."
    : c.includes("invalid-email") ? "Adresse e-mail invalide."
    : c.includes("popup-blocked") ? "Fenêtre bloquée par le navigateur : autorise les fenêtres pour cette page ou utilise ton e-mail."
    : c.includes("popup-closed") ? "Connexion annulée." : (e && e.message && !c ? e.message : "Échec de la connexion. Réessaie.");
}
$("google").onclick = async () => { $("err").textContent = ""; try { signedIn(await signInWithPopup(auth, new GoogleAuthProvider())); } catch (e) { fail(e); } };
$("signin").onclick = async () => { $("err").textContent = ""; try { signedIn(await signInWithEmailAndPassword(auth, $("email").value.trim(), $("pass").value)); } catch (e) { fail(e); } };
$("deny").onclick = () => { location.href = ${denyUrl}; };
$("allow").onclick = async () => {
  $("err").textContent = ""; $("allow").disabled = true;
  try {
    const idToken = await user.getIdToken();
    const r = await fetch("/mcp/authorize", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...params, idToken }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.redirect) throw new Error(d.error_description || "Échec de l’autorisation");
    location.href = d.redirect;
  } catch (e) { $("allow").disabled = false; fail(e); }
};
</script></body></html>`);
}

/** La page a connecté la personne : on revalide tout côté serveur, puis on délivre le code. */
async function approve(req, res) {
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  const r = await checkAuthorize({ ...b, response_type: 'code', code_challenge_method: 'S256' });
  if (!r.ok) return oauthError(res, 400, 'invalid_request', 'Demande invalide, recommence depuis ton assistant.');
  if (typeof b.idToken !== 'string') return oauthError(res, 401, 'access_denied', 'Connexion requise.');
  let decoded;
  try {
    decoded = await getAuth().verifyIdToken(b.idToken);
  } catch {
    return oauthError(res, 401, 'access_denied', 'Connexion expirée, réessaie.');
  }
  const code = randomBytes(32).toString('base64url');
  await codes().doc(sha256hex(code)).set({
    uid: decoded.uid,
    email: decoded.email ?? '',
    clientId: r.ok.client.id,
    clientName: r.ok.client.name,
    redirectUri: r.ok.redirectUri,
    challenge: r.ok.challenge,
    expiresAt: Timestamp.fromMillis(Date.now() + CODE_TTL_MS),
  });
  res.set('Cache-Control', 'no-store');
  return res.status(200).json({ redirect: withParams(r.ok.redirectUri, { code, state: r.ok.state, iss: ORIGIN }) });
}

function tokenResponse(res, at, rt) {
  res.set('Cache-Control', 'no-store');
  res.set('Pragma', 'no-cache');
  return res.status(200).json({ access_token: at, token_type: 'Bearer', expires_in: ACCESS_TTL_S, refresh_token: rt, scope: OAUTH_SCOPE });
}

async function token(req, res) {
  if (req.method !== 'POST') return res.status(405).end();
  const f = formBody(req);
  const client = await clientFromRequest(req, f);
  if (!client) return oauthError(res, 401, 'invalid_client');
  if (f.resource && !sameResource(f.resource, RESOURCE)) return oauthError(res, 400, 'invalid_target');

  if (f.grant_type === 'authorization_code') {
    if (!f.code) return oauthError(res, 400, 'invalid_request');
    const ref = codes().doc(sha256hex(f.code));
    const c = await db().runTransaction(async (tx) => {
      const s = await tx.get(ref);
      if (!s.exists) return null;
      tx.delete(ref); // usage unique
      return s.data();
    });
    if (!c || c.expiresAt.toMillis() < Date.now() || c.clientId !== client.id || c.redirectUri !== f.redirect_uri || !pkceOk(f.code_verifier, c.challenge)) {
      return oauthError(res, 400, 'invalid_grant');
    }
    const rt = randomBytes(32).toString('base64url');
    const g = grants().doc();
    await g.set({
      uid: c.uid, email: c.email, clientId: client.id, clientName: c.clientName, refreshHash: sha256hex(rt),
      createdAt: FieldValue.serverTimestamp(), lastUsedAt: FieldValue.serverTimestamp(), expiresAt: Timestamp.fromMillis(Date.now() + REFRESH_TTL_MS),
    });
    return tokenResponse(res, signAccess({ uid: c.uid, gid: g.id, cid: client.id, aud: RESOURCE }, secret()), `${g.id}.${rt}`);
  }

  if (f.grant_type === 'refresh_token') {
    const [gid, rt] = (f.refresh_token ?? '').split('.');
    if (!gid || !rt || !/^[A-Za-z0-9]{10,40}$/.test(gid)) return oauthError(res, 400, 'invalid_grant');
    const ref = grants().doc(gid);
    const next = randomBytes(32).toString('base64url');
    const out = await db().runTransaction(async (tx) => {
      const s = await tx.get(ref);
      if (!s.exists || s.get('clientId') !== client.id) return null;
      if (s.get('refreshHash') !== sha256hex(rt) || s.get('expiresAt').toMillis() < Date.now()) {
        tx.delete(ref); // rejoué (peut-être volé) ou expiré : on coupe tout
        return null;
      }
      tx.update(ref, { refreshHash: sha256hex(next), lastUsedAt: FieldValue.serverTimestamp(), expiresAt: Timestamp.fromMillis(Date.now() + REFRESH_TTL_MS) });
      return { uid: s.get('uid') };
    });
    if (!out) return oauthError(res, 400, 'invalid_grant');
    return tokenResponse(res, signAccess({ uid: out.uid, gid, cid: client.id, aud: RESOURCE }, secret()), `${gid}.${next}`);
  }
  return oauthError(res, 400, 'unsupported_grant_type');
}

async function revoke(req, res) {
  if (req.method !== 'POST') return res.status(405).end();
  const f = formBody(req);
  const client = await clientFromRequest(req, f);
  if (!client) return oauthError(res, 401, 'invalid_client');
  const [gid, rt] = (f.token ?? '').split('.');
  if (gid && rt && /^[A-Za-z0-9]{10,40}$/.test(gid)) {
    const ref = grants().doc(gid);
    const s = await ref.get();
    if (s.exists && s.get('clientId') === client.id && s.get('refreshHash') === sha256hex(rt)) await ref.delete();
  }
  return res.status(200).end();
}

// --- Aiguillage ---

export async function route(req, res) {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id');
  res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.set('Access-Control-Expose-Headers', 'WWW-Authenticate');
  if (req.method === 'OPTIONS') return res.status(204).end();
  const path = req.path.replace(/\/+$/, '') || '/';
  try {
    if (path.startsWith('/.well-known/oauth-protected-resource')) {
      res.set('Cache-Control', 'public, max-age=3600');
      return res.status(200).json(protectedResourceMetadata(ORIGIN));
    }
    if (path.startsWith('/.well-known/oauth-authorization-server') || path.startsWith('/.well-known/openid-configuration')) {
      res.set('Cache-Control', 'public, max-age=3600');
      return res.status(200).json(authServerMetadata(ORIGIN));
    }
    res.set('Cache-Control', 'no-store');
    switch (path) {
      case '/mcp':
        return await mcpEndpoint(req, res);
      case '/mcp/register':
        return await register(req, res);
      case '/mcp/authorize':
        return req.method === 'POST' ? await approve(req, res) : await authorizePage(req, res);
      case '/mcp/token':
        return await token(req, res);
      case '/mcp/revoke':
        return await revoke(req, res);
      default:
        return res.status(404).json({ error: 'introuvable' });
    }
  } catch (e) {
    logger.error('mcp', { path, err: String(e?.stack ?? e) });
    if (!res.headersSent) return res.status(500).json({ error: 'server_error' });
  }
}

export const mcp = onRequest(
  { region: 'europe-west6', secrets: [VAPID_PRIVATE], memory: '256MiB', maxInstances: 5, timeoutSeconds: 60, invoker: 'public' },
  route,
);
