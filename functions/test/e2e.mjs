// Essai complet du serveur MCP sur les émulateurs Firebase (Auth + Firestore), sans toucher à la prod :
//   npx firebase emulators:exec --only auth,firestore --project demo-agenda "node test/e2e.mjs"
// Parcours : métadonnées → 401 → enregistrement → page de connexion → code → jetons → outils → rafraîchissement → rejeu.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

process.env.VAPID_PRIVATE_KEY ??= 'secret-de-test';
initializeApp({ projectId: process.env.GCLOUD_PROJECT || 'demo-agenda' });
const { route } = await import('../mcp.js');
const db = getFirestore();

/** Appelle route() avec une fausse requête Express et renvoie { status, headers, body }. */
function call(method, path, { body, query = {}, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    const req = { method, path, query, body, get: (k) => h[k.toLowerCase()] };
    const out = { status: 200, headers: {}, body: undefined };
    const res = {
      headersSent: false,
      set(k, v) { out.headers[k.toLowerCase()] = v; return res; },
      status(s) { out.status = s; return res; },
      json(v) { out.body = v; res.headersSent = true; resolve(out); return res; },
      send(v) { out.body = typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v; res.headersSent = true; resolve(out); return res; },
      end() { res.headersSent = true; resolve(out); return res; },
      redirect(s, url) { out.status = s; out.headers.location = url; res.headersSent = true; resolve(out); return res; },
    };
    route(req, res).catch(reject);
  });
}

const ok = (label) => console.log(`✓ ${label}`);

// --- Données : un couple avec quelques rendez-vous ---
const host = process.env.FIREBASE_AUTH_EMULATOR_HOST;
assert.ok(host, 'émulateur Auth absent');
async function signUp(email) {
  const r = await fetch(`http://${host}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: 'motdepasse', returnSecureToken: true }),
  });
  const d = await r.json();
  return { uid: d.localId, idToken: d.idToken };
}
const david = await signUp('david@test.ch');
const karin = await signUp('karin@test.ch');
const lonely = await signUp('seul@test.ch');
const HID = 'TESTFOYR';
await db.doc(`households/${HID}`).set({
  members: [david.uid, karin.uid],
  people: { [david.uid]: { name: 'David', slot: 0 }, [karin.uid]: { name: 'Karin', slot: 1 } },
  lists: [{ id: 'maison', name: 'Maison' }, { id: 'courses', name: 'Courses' }],
});
await db.doc(`users/${david.uid}`).set({ hid: HID });
await db.doc(`users/${karin.uid}`).set({ hid: HID });
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Zurich' }).format(new Date());
await db.collection(`households/${HID}/events`).add({ title: 'Dentiste', date: today, start: '09:00', end: null, place: 'Genève', owner: david.uid });

// --- Découverte ---
let r = await call('GET', '/.well-known/oauth-protected-resource/mcp');
assert.equal(r.body.resource, 'https://agenda-a-deux-dm.web.app/mcp');
r = await call('GET', '/.well-known/oauth-authorization-server');
assert.equal(r.body.token_endpoint, 'https://agenda-a-deux-dm.web.app/mcp/token');
ok('métadonnées OAuth');

r = await call('POST', '/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'initialize' } });
assert.equal(r.status, 401);
assert.match(r.headers['www-authenticate'], /resource_metadata=/);
r = await call('POST', '/mcp', { body: {}, headers: { Authorization: 'Bearer faux.jeton' } });
assert.equal(r.status, 401);
assert.match(r.headers['www-authenticate'], /invalid_token/);
ok('401 + WWW-Authenticate sans jeton ou avec un faux');

// --- Enregistrement ---
r = await call('POST', '/mcp/register', { body: { client_name: 'Pirate', redirect_uris: ['https://evil.example/cb'] } });
assert.equal(r.status, 400);
const REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect';
r = await call('POST', '/mcp/register', { body: { client_name: 'ChatGPT', redirect_uris: [REDIRECT] } });
assert.equal(r.status, 201);
const clientId = r.body.client_id;
ok('enregistrement : evil.example refusé, chatgpt.com accepté');

// --- Autorisation ---
const verifier = randomBytes(40).toString('base64url');
const challenge = createHash('sha256').update(verifier).digest('base64url');
const q = { client_id: clientId, redirect_uri: REDIRECT, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 'xyz', scope: 'agenda' };
r = await call('GET', '/mcp/authorize', { query: q });
assert.equal(r.status, 200);
assert.match(r.body, /<b>ChatGPT<\/b> demande l’accès/);
r = await call('GET', '/mcp/authorize', { query: { ...q, redirect_uri: 'https://chatgpt.com/autre' } });
assert.equal(r.status, 400);
r = await call('GET', '/mcp/authorize', { query: { ...q, code_challenge_method: 'plain' } });
assert.equal(r.status, 302);
assert.match(r.headers.location, /error=invalid_request/);
ok('page de connexion ; mauvaise adresse de retour = page d’erreur ; PKCE plain refusé');

async function authorize(user) {
  const a = await call('POST', '/mcp/authorize', { body: { client_id: clientId, redirect_uri: REDIRECT, state: 'xyz', code_challenge: challenge, idToken: user.idToken } });
  assert.equal(a.status, 200, JSON.stringify(a.body));
  const u = new URL(a.body.redirect);
  assert.equal(u.searchParams.get('state'), 'xyz');
  return u.searchParams.get('code');
}
r = await call('POST', '/mcp/authorize', { body: { client_id: clientId, redirect_uri: REDIRECT, state: 'xyz', code_challenge: challenge, idToken: 'bidon' } });
assert.equal(r.status, 401);
const code = await authorize(david);

const form = (o) => new URLSearchParams(o).toString();
r = await call('POST', '/mcp/token', { body: form({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: 'x'.repeat(43) }) });
assert.equal(r.body.error, 'invalid_grant'); // mauvais vérificateur… et le code est grillé (usage unique)
const code2 = await authorize(david);
r = await call('POST', '/mcp/token', { body: { grant_type: 'authorization_code', code: code2, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier } });
assert.equal(r.status, 200, JSON.stringify(r.body));
let { access_token: at, refresh_token: rt } = r.body;
r = await call('POST', '/mcp/token', { body: { grant_type: 'authorization_code', code: code2, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier } });
assert.equal(r.body.error, 'invalid_grant');
ok('code : jeton idToken faux refusé, PKCE vérifié, usage unique');

// --- MCP ---
let id = 0;
async function rpc(method, params, token = at) {
  const x = await call('POST', '/mcp', { body: { jsonrpc: '2.0', id: ++id, method, params }, headers: { Authorization: `Bearer ${token}` } });
  assert.equal(x.status, 200, JSON.stringify(x.body));
  return x.body.result ?? x.body;
}
const tool = async (name, args, token) => {
  const res = await rpc('tools/call', { name, arguments: args }, token);
  return { text: res.content[0].text, isError: res.isError };
};
r = await rpc('initialize', { protocolVersion: '2025-06-18' });
assert.equal(r.protocolVersion, '2025-06-18');
assert.equal(r.serverInfo.title, 'Agenda à deux');
r = await call('POST', '/mcp', { body: { jsonrpc: '2.0', method: 'notifications/initialized' }, headers: { Authorization: `Bearer ${at}` } });
assert.equal(r.status, 202);
r = await rpc('tools/list');
assert.equal(r.tools.length, 8);
ok('initialize, notification (202), 8 outils');

let t = await tool('agenda_voir', {});
assert.match(t.text, /Dentiste · Genève · David \(moi\)/);
t = await tool('agenda_ajouter', { titre: 'Souper chez Paul', date: today, heure: '19h30', pour: 'nous', lieu: 'Carouge' });
assert.equal(t.isError, false, t.text);
const newId = t.text.match(/id: (\w+)/)[1];
const saved = (await db.doc(`households/${HID}/events/${newId}`).get()).data();
assert.equal(saved.createdBy, david.uid);
assert.equal(saved.source, 'mcp');
assert.equal(saved.owner, 'both');
assert.equal(saved.start, '19:30');
assert.equal(saved.remind, 60);
t = await tool('agenda_ajouter', { titre: 'souper chez paul', date: today, heure: '19:30' });
assert.match(t.text, /Déjà dans l’agenda/);
ok('ajout d’un rendez-vous (forme de l’app, createdBy → notif à Karin) et pas de doublon');

t = await tool('agenda_ajouter', { titre: 'Yoga', date: today, heure: '18:00', repeter: 'semaine', pour: 'Karin' });
assert.match(t.text, /🔁 Ajouté chaque semaine/);
const yoga = (await db.collection(`households/${HID}/events`).where('title', '==', 'Yoga').get()).docs;
assert.ok(yoga.length >= 13 && yoga.every((d) => d.get('seriesId') === yoga[0].get('seriesId') && d.get('owner') === karin.uid));
t = await tool('agenda_modifier', { id: yoga[0].id, lieu: 'Studio', toute_la_serie: true });
assert.equal(t.isError, false, t.text);
assert.ok((await db.collection(`households/${HID}/events`).where('place', '==', 'Studio').get()).size === yoga.length);
t = await tool('agenda_supprimer', { id: yoga[0].id, portee: 'serie' });
assert.equal((await db.collection(`households/${HID}/events`).where('title', '==', 'Yoga').get()).size, 0);
ok(`série de ${yoga.length} dates : ajout, modification de toute la série, suppression`);

t = await tool('agenda_ajouter', { type: 'vacances', titre: 'Crète', date: '2027-07-10', date_fin: '2027-07-24', pour: 'nous' });
assert.equal(t.isError, false, t.text);
t = await tool('agenda_ajouter', { type: 'anniversaire', titre: 'Léa', date: '2019-12-20' });
assert.equal(t.isError, false, t.text);
t = await tool('agenda_voir', { du: today, au: '2027-12-31', type: 'vacances' });
assert.match(t.text, /Crète · du samedi 10 juillet 2027/);
ok('vacances + anniversaire');

t = await tool('agenda_ajouter_tache', { titre: 'Lait', liste: 'courses', pour: 'nous' });
const taskId = t.text.match(/id: (\w+)/)[1];
t = await tool('agenda_modifier_tache', { id: taskId, faite: true });
assert.match(t.text, /Cochée/);
const task = (await db.doc(`households/${HID}/tasks/${taskId}`).get()).data();
assert.equal(task.done, true);
assert.equal(task.doneOn, today);
assert.equal(task.createdBy, david.uid);
t = await tool('agenda_taches', { etat: 'faites' });
assert.match(t.text, /☑ Lait/);
t = await tool('agenda_modifier_tache', { id: taskId, supprimer: true });
assert.equal((await db.doc(`households/${HID}/tasks/${taskId}`).get()).exists, false);
t = await tool('agenda_echeances', {});
assert.match(t.text, /Aucune échéance/);
ok('tâches : ajout, cochée, liste, suppression ; échéances');

t = await tool('agenda_modifier', { id: 'inexistant', titre: 'x' });
assert.equal(t.isError, true);
t = await tool('agenda_inconnu', {});
assert.equal(t.isError, true);
ok('erreurs propres (id inconnu, outil inconnu)');

// Un compte sans foyer : message clair.
const code3 = await authorize(lonely);
r = await call('POST', '/mcp/token', { body: { grant_type: 'authorization_code', code: code3, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier } });
t = await tool('agenda_voir', {}, r.body.access_token);
assert.match(t.text, /pas encore d’agenda/);
ok('compte sans agenda : invitation à ouvrir l’app');

// --- Rafraîchissement et rejeu ---
r = await call('POST', '/mcp/token', { body: { grant_type: 'refresh_token', refresh_token: rt, client_id: clientId } });
assert.equal(r.status, 200);
const at2 = r.body.access_token;
const rt2 = r.body.refresh_token;
assert.notEqual(rt2, rt);
t = await tool('agenda_voir', {}, at2);
assert.match(t.text, /Souper chez Paul/);
r = await call('POST', '/mcp/token', { body: { grant_type: 'refresh_token', refresh_token: rt, client_id: clientId } });
assert.equal(r.body.error, 'invalid_grant'); // ancien jeton rejoué → accès coupé
r = await call('POST', '/mcp', { body: { jsonrpc: '2.0', id: 99, method: 'tools/list' }, headers: { Authorization: `Bearer ${at2}` } });
assert.equal(r.status, 401);
ok('rafraîchissement tournant ; rejeu de l’ancien jeton = accès coupé');

console.log('\nTout est bon ✅');
process.exit(0);
