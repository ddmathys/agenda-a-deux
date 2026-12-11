// Tests de la logique du serveur MCP (sans réseau ni Firestore) : node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { pkceOk, readAccess, redirectAllowed, signAccess } from '../oauth_core.js';
import {
  buildEvents, buildTask, deleteEvents, listDeadlines, listTasks, normDate, normTime, ownerOf, patchEvents, patchTask, repeatDates, viewAgenda,
} from '../mcp_tools.js';

const ME = 'uidDavid';
const KARIN = 'uidKarin';
const ctx = () => ({
  uid: ME,
  partner: KARIN,
  people: { [ME]: { name: 'David', slot: 0 }, [KARIN]: { name: 'Karin', slot: 1 } },
  lists: [{ id: 'maison', name: 'Maison' }, { id: 'courses', name: 'Courses' }, { id: 'admin', name: 'Admin & papiers' }],
  today: '2026-12-11',
  events: [
    { id: 'e1', title: 'Dentiste', date: '2026-12-14', start: '09:00', end: '10:00', place: 'Genève', owner: ME },
    { id: 'e2', title: 'Souper chez Paul', date: '2026-12-11', start: '19:30', end: null, place: '', owner: 'both', gcalId: 'g1' },
    { id: 'b1', title: 'Léa', date: '2019-12-20', start: null, end: null, place: '', owner: 'both', birthday: true },
    { id: 'v1', title: 'Crète', date: '2027-07-10', dateEnd: '2027-07-24', start: null, end: null, place: 'Chania', owner: 'both', vacation: true },
    { id: 's1', title: 'Piscine', date: '2026-12-15', start: '18:00', end: null, owner: KARIN, seriesId: 'S', repeat: 'week' },
    { id: 's2', title: 'Piscine', date: '2026-12-22', start: '18:00', end: null, owner: KARIN, seriesId: 'S', repeat: 'week' },
    { id: 's3', title: 'Piscine', date: '2026-12-29', start: '18:00', end: null, owner: KARIN, seriesId: 'S', repeat: 'week' },
  ],
  tasks: [
    { id: 't1', title: 'Appeler la régie', list: 'admin', due: '2026-12-10', time: null, owner: ME, done: false },
    { id: 't2', title: 'Lait', list: 'courses', due: null, time: null, owner: 'both', done: false },
    { id: 't3', title: 'Sapin', list: 'maison', due: '2026-12-05', time: null, owner: 'both', done: true, doneOn: '2026-12-05' },
  ],
  deadlines: [
    { id: 'd1', title: 'Assurance auto', provider: 'Zurich', kind: 'assurance', amount: 900, per: 'year', every: 12, next: '2027-06-01', notice: 4, owner: ME, note: '' },
    { id: 'd2', title: 'Netflix', provider: '', kind: 'abo', amount: 18, per: 'month', every: 1, next: '2026-11-03', notice: 0, owner: 'both', note: '' },
  ],
});

// --- OAuth ---

test('PKCE S256', () => {
  const v = 'a'.repeat(50);
  const c = createHash('sha256').update(v).digest('base64url');
  assert.equal(pkceOk(v, c), true);
  assert.equal(pkceOk('b'.repeat(50), c), false);
  assert.equal(pkceOk('court', c), false);
});

test('adresses de retour autorisées seulement pour ChatGPT/Claude', () => {
  assert.equal(redirectAllowed('https://chatgpt.com/connector_platform_oauth_redirect'), true);
  assert.equal(redirectAllowed('https://claude.ai/api/mcp/auth_callback'), true);
  assert.equal(redirectAllowed('https://evil.example/cb'), false);
  assert.equal(redirectAllowed('http://chatgpt.com/cb'), false);
  assert.equal(redirectAllowed('http://localhost:6274/cb'), true);
  assert.equal(redirectAllowed('https://chatgpt.com/cb#x'), false);
});

test('jeton d’accès : signature, audience, expiration', () => {
  const at = signAccess({ uid: 'u', gid: 'g', cid: 'c', aud: 'https://x/mcp' }, 's3cret', 1_000_000);
  assert.equal(readAccess(at, 's3cret', 'https://x/mcp', 1_000_000)?.uid, 'u');
  assert.equal(readAccess(at, 's3cret', 'https://x/mcp/', 1_000_000)?.uid, 'u');
  assert.equal(readAccess(at, 'autre', 'https://x/mcp', 1_000_000), null);
  assert.equal(readAccess(at, 's3cret', 'https://y/mcp', 1_000_000), null);
  assert.equal(readAccess(at, 's3cret', 'https://x/mcp', 1_000_000 + 3601_000), null);
  const [b, s] = at.split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(b, 'base64url')), uid: 'pirate' })).toString('base64url');
  assert.equal(readAccess(`${forged}.${s}`, 's3cret', 'https://x/mcp', 1_000_000), null);
});

// --- Petits outils ---

test('heures et dates', () => {
  assert.equal(normTime('9h'), '09:00');
  assert.equal(normTime('9h30'), '09:30');
  assert.equal(normTime('18:05'), '18:05');
  assert.equal(normTime(''), null);
  assert.equal(normTime('25:00'), undefined);
  assert.equal(normTime('midi'), undefined);
  assert.equal(normDate('2026-02-30'), undefined);
  assert.equal(normDate('2028-02-29'), '2028-02-29');
});

test('pour : moi / autre / nous / prénom', () => {
  const c = ctx();
  assert.equal(ownerOf('moi', c), ME);
  assert.equal(ownerOf('Karin', c), KARIN);
  assert.equal(ownerOf('karin', c), KARIN);
  assert.equal(ownerOf('autre', c), KARIN);
  assert.equal(ownerOf('Nous', c), 'both');
  assert.equal(ownerOf(undefined, c, ME), ME);
  assert.equal(ownerOf('Jean', c, ME), undefined);
});

test('répétition : comme src/repeat.ts (le 31 sauté)', () => {
  assert.deepEqual(repeatDates('2026-01-31', 'month', '2026-05-31'), ['2026-01-31', '2026-03-31', '2026-05-31']);
  assert.equal(repeatDates('2026-12-15', 'week', '2027-01-12').length, 5);
  assert.equal(repeatDates('2026-12-15', 'day', '2026-12-15').length, 1);
});

// --- Lecture ---

test('agenda_voir : 14 jours par défaut, groupés par jour, avec id et tâches datées', () => {
  const t = viewAgenda({}, ctx());
  assert.match(t, /aujourd’hui \(vendredi 11 décembre 2026\)/);
  assert.match(t, /19:30 · Souper chez Paul · nous deux \(id: e2\)/);
  assert.match(t, /09:00–10:00 · Dentiste · Genève · David \(moi\) \(id: e1\)/);
  assert.match(t, /anniversaire de Léa \(7 ans\) · dimanche 20 décembre 2026 \(id: b1\)/);
  assert.match(t, /Piscine · Karin · se répète \(chaque semaine\) \(id: s1\)/);
  assert.doesNotMatch(t, /Crète/); // en juillet
  assert.doesNotMatch(t, /Appeler la régie/); // échéance passée, hors période
});

test('agenda_voir : vacances sur un an, recherche sans accent', () => {
  const t = viewAgenda({ du: '2026-12-11', au: '2027-12-11', type: 'vacances' }, ctx());
  assert.match(t, /Crète · du samedi 10 juillet 2027 au samedi 24 juillet 2027 · Chania · nous deux \(id: v1\)/);
  assert.match(viewAgenda({ recherche: 'lea', du: '2026-12-01', au: '2027-12-31' }, ctx()), /Léa/);
  assert.match(viewAgenda({ recherche: 'zzz' }, ctx()), /Rien de prévu/);
  // Deux anniversaires sur une période de plus d'un an.
  assert.equal((viewAgenda({ du: '2026-12-01', au: '2027-12-31', type: 'anniversaires' }, ctx()).match(/Léa/g) ?? []).length, 2);
});

test('agenda_taches et échéances', () => {
  const t = listTasks({}, ctx());
  assert.match(t, /2 tâche\(s\) à faire/);
  assert.match(t, /⚠️ en retard/);
  assert.doesNotMatch(t, /Sapin/);
  assert.match(listTasks({ etat: 'faites' }, ctx()), /☑ Sapin/);
  assert.match(listTasks({ liste: 'courses' }, ctx()), /Lait/);
  const d = listDeadlines({}, ctx());
  assert.match(d, /Netflix · abonnement · 18 CHF\/mois · échéance le .* 2027/); // reportée au cycle suivant
  assert.match(d, /Assurance auto \(Zurich\).*résilier au plus tard le .*2027/);
});

// --- Écriture ---

test('ajouter un rendez-vous (forme identique à l’app)', () => {
  const r = buildEvents({ titre: 'Coiffeur', date: '2026-12-18', heure: '14h', heure_fin: '15h', lieu: 'Carouge', pour: 'Karin' }, ctx());
  assert.equal(r.ok, true);
  assert.deepEqual(r.docs, [{ title: 'Coiffeur', date: '2026-12-18', start: '14:00', end: '15:00', place: 'Carouge', owner: KARIN, birthday: false, vacation: false, dateEnd: null, remind: 60 }]);
  assert.match(r.text, /vendredi 18 décembre 2026 à 14:00–15:00/);
});

test('ajouter : erreurs claires et pas de doublon', () => {
  assert.equal(buildEvents({ titre: 'X', date: '18.12.2026' }, ctx()).ok, false);
  assert.equal(buildEvents({ titre: '', date: '2026-12-18' }, ctx()).ok, false);
  assert.equal(buildEvents({ titre: 'X', date: '2026-12-18', heure: '15:00', heure_fin: '14:00' }, ctx()).ok, false);
  assert.equal(buildEvents({ titre: 'X', date: '2026-12-18', pour: 'Jean' }, ctx()).ok, false);
  const twin = buildEvents({ titre: 'souper chez paul', date: '2026-12-11', heure: '19:30' }, ctx());
  assert.equal(twin.ok, true);
  assert.deepEqual(twin.docs, []);
  assert.match(twin.text, /Déjà dans l’agenda/);
});

test('ajouter vacances, anniversaire, série', () => {
  const v = buildEvents({ type: 'vacances', titre: 'Ski', date: '2027-02-06', date_fin: '2027-02-13', pour: 'nous' }, ctx());
  assert.deepEqual(v.docs[0], { title: 'Ski', date: '2027-02-06', start: null, end: null, place: '', owner: 'both', birthday: false, vacation: true, dateEnd: '2027-02-13' });
  assert.equal(buildEvents({ type: 'vacances', titre: 'Ski', date: '2027-02-06' }, ctx()).ok, false);
  const b = buildEvents({ type: 'anniversaire', titre: 'Maman', date: '1960-03-12' }, ctx());
  assert.equal(b.docs[0].birthday, true);
  assert.equal(b.docs[0].owner, 'both');
  assert.match(b.text, /vendredi 12 mars 2027, 67 ans/);
  assert.equal(buildEvents({ type: 'anniversaire', titre: 'Tom', date: '04-02' }, ctx()).docs[0].date, '2026-04-02');
  const s = buildEvents({ titre: 'Yoga', date: '2027-01-05', heure: '19:00', repeter: 'semaine', jusqu_au: '2027-02-02' }, ctx());
  assert.equal(s.docs.length, 5);
  assert.equal(s.series, true);
  assert.ok(s.docs.every((d) => d.repeat === 'week'));
  assert.equal(buildEvents({ titre: 'Yoga', date: '2027-01-05', repeter: 'jour', jusqu_au: '2028-01-05' }, ctx()).ok, false); // > 200 dates
});

test('modifier un rendez-vous, une série', () => {
  const r = patchEvents({ id: 'e1', heure: '10:30', heure_fin: '11:00' }, ctx());
  assert.deepEqual(r.patch, { start: '10:30', end: '11:00' });
  assert.deepEqual(r.ids, ['e1']);
  assert.equal(patchEvents({ id: 'e1', heure_fin: '08:00' }, ctx()).ok, false);
  assert.deepEqual(patchEvents({ id: 'e1', heure: '' }, ctx()).patch, { start: null, end: null });
  const s = patchEvents({ id: 's2', lieu: 'Vernets', toute_la_serie: true }, ctx());
  assert.deepEqual(s.ids, ['s1', 's2', 's3']);
  assert.equal(patchEvents({ id: 's2', date: '2026-12-23', toute_la_serie: true }, ctx()).ok, false);
  assert.match(patchEvents({ id: 'e2', titre: 'Souper chez Paul et Anne' }, ctx()).text, /Google Agenda/);
  assert.equal(patchEvents({ id: 'nope', titre: 'x' }, ctx()).ok, false);
  assert.equal(patchEvents({ id: 'e1' }, ctx()).ok, false);
  assert.deepEqual(patchEvents({ id: 'v1', date_fin: '2027-07-20' }, ctx()).patch, { dateEnd: '2027-07-20' });
  assert.equal(patchEvents({ id: 'v1', date_fin: '2027-07-01' }, ctx()).ok, false);
});

test('supprimer : celui-ci / suivants / série', () => {
  assert.deepEqual(deleteEvents({ id: 's2' }, ctx()).ids, ['s2']);
  assert.deepEqual(deleteEvents({ id: 's2', portee: 'suivants' }, ctx()).ids, ['s2', 's3']);
  assert.deepEqual(deleteEvents({ id: 's2', portee: 'serie' }, ctx()).ids, ['s1', 's2', 's3']);
  assert.deepEqual(deleteEvents({ id: 'e1', portee: 'serie' }, ctx()).ids, ['e1']);
  assert.equal(deleteEvents({ id: 'x' }, ctx()).ok, false);
});

test('tâches : ajouter, cocher, modifier, supprimer', () => {
  const a = buildTask({ titre: 'Pain', liste: 'courses', pour: 'nous' }, ctx());
  assert.deepEqual(a.doc, { title: 'Pain', list: 'courses', due: null, time: null, owner: 'both' });
  assert.equal(buildTask({ titre: 'Pain' }, ctx()).doc.list, 'maison');
  assert.equal(buildTask({ titre: 'Pain', liste: 'Bricolage' }, ctx()).ok, false);
  assert.equal(buildTask({ titre: 'lait' }, ctx()).doc, null); // déjà à faire
  assert.deepEqual(buildTask({ titre: 'Vélo', echeance: '2026-12-20', heure: '9h' }, ctx()).doc.time, '09:00');
  assert.deepEqual(patchTask({ id: 't1', faite: true }, ctx()).patch, { done: true, doneOn: '2026-12-11' });
  assert.deepEqual(patchTask({ id: 't3', faite: false }, ctx()).patch, { done: false, doneOn: null });
  assert.deepEqual(patchTask({ id: 't1', echeance: '' }, ctx()).patch, { due: null, time: null });
  assert.equal(patchTask({ id: 't1', supprimer: true }, ctx()).remove, true);
  assert.equal(patchTask({ id: 't1' }, ctx()).ok, false);
});
