/**
 * Outils MCP d'Agenda à deux : la logique pure (sans Firestore, testable avec node --test).
 *
 * Chaque outil reçoit un contexte { uid, partner, people, lists, today, events, tasks, deadlines }
 * et renvoie du texte pour l'assistant, plus, pour les écritures, ce qu'il faut écrire.
 * Les fiches écrites ont exactement la forme de celles de l'app (src/screens/AddSheet.tsx).
 */
import { addDays, addMonths, age, birthdayIn, dayLabel, deadlineNext } from './lib.js';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
export const MAX_DATES = 200; // comme src/repeat.ts

const DAYS = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];
const MONTHS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];

/** « samedi 14 novembre 2026 » */
export function longDate(k) {
  const [y, m, d] = k.split('-').map(Number);
  return `${DAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]} ${d === 1 ? '1er' : d} ${MONTHS[m - 1]} ${y}`;
}

/** « aujourd'hui », « demain », ou la date en toutes lettres. */
function when(k, today) {
  if (k === today) return `aujourd’hui (${longDate(k)})`;
  if (k === addDays(today, 1)) return `demain (${longDate(k)})`;
  return longDate(k);
}

const fold = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

/** « 9h », « 9h30 », « 09:00 », « 9:5 » → « 09:00 » ; absent ou vide → null ; illisible → undefined. */
export function normTime(v) {
  if (v === undefined || v === null || v === '') return null;
  const m = String(v).trim().toLowerCase().match(/^(\d{1,2})\s*(?:[:hH.]\s*(\d{1,2})?)?$/);
  if (!m) return undefined;
  const h = Number(m[1]);
  const mi = Number(m[2] ?? 0);
  if (h > 23 || mi > 59) return undefined;
  return `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}`;
}

/** Une date AAAA-MM-JJ qui existe vraiment ; absente ou vide → null ; illisible → undefined. */
export function normDate(v) {
  if (v === undefined || v === null || v === '') return null;
  const s = String(v).trim();
  if (!DATE.test(s)) return undefined;
  const [y, m, d] = s.split('-').map(Number);
  const x = new Date(Date.UTC(y, m - 1, d));
  return x.getUTCFullYear() === y && x.getUTCMonth() === m - 1 && x.getUTCDate() === d ? s : undefined;
}

const clip = (s, n) => String(s ?? '').trim().slice(0, n);

/** « moi », « autre », « nous », ou un prénom → uid ou 'both'. undefined si illisible. */
export function ownerOf(pour, ctx, fallback) {
  if (pour === undefined || pour === null || pour === '') return fallback;
  const p = fold(pour);
  if (['moi', 'me', 'je'].includes(p)) return ctx.uid;
  if (['nous', 'les deux', 'tous les deux', 'both', 'ensemble', 'couple'].includes(p)) return 'both';
  if (['autre', 'l autre', "l'autre", 'partenaire', 'ma moitie'].includes(p)) return ctx.partner ?? undefined;
  for (const [id, person] of Object.entries(ctx.people ?? {})) {
    if (fold(person?.name) === p || fold(person?.name).split(' ')[0] === p) return id;
  }
  return undefined;
}

/** Nom affiché d'un propriétaire. */
export function whoOf(owner, ctx) {
  if (owner === 'both') return 'nous deux';
  if (owner === ctx.uid) return `${ctx.people?.[owner]?.name ?? 'moi'} (moi)`;
  return ctx.people?.[owner]?.name ?? '?';
}

function pourHelp(ctx) {
  const other = ctx.partner ? ctx.people?.[ctx.partner]?.name : null;
  return `« pour » : moi, ${other ? `${other} (ou autre)` : 'autre'} ou nous`;
}

// --- Répétition (même calcul que src/repeat.ts) ---

const REPEAT = { jour: 'day', semaine: 'week', mois: 'month', day: 'day', week: 'week', month: 'month' };

export function repeatDates(first, repeat, until) {
  if (repeat === 'none') return [first];
  const out = [];
  const [y, m, d] = first.split('-').map(Number);
  for (let i = 0; i < 1000 && out.length <= MAX_DATES; i++) {
    let k;
    if (repeat === 'day') k = addDays(first, i);
    else if (repeat === 'week') k = addDays(first, i * 7);
    else {
      const x = new Date(Date.UTC(y, m - 1 + i, d));
      if (x.getUTCDate() !== d) continue; // le 31 n'existe pas tous les mois : on saute
      k = x.toISOString().slice(0, 10);
    }
    if (k > until) break;
    out.push(k);
  }
  return out;
}

/** Fin proposée : un mois pour « chaque jour », trois pour « chaque semaine », un an pour « chaque mois ». */
export const defaultUntil = (first, repeat) => addMonths(first, repeat === 'day' ? 1 : repeat === 'week' ? 3 : 12);

// --- Lecture : agenda ---

/** Une ligne d'événement pour l'assistant (avec son id). */
function eventLine(e, ctx, on) {
  if (e.birthday) {
    const a = age(e, on);
    return `- 🎂 ${on === e.date ? 'naissance' : 'anniversaire'} de ${e.title}${a ? ` (${a})` : ''} · ${longDate(on)} (id: ${e.id})`;
  }
  if (e.vacation) {
    return `- 🏖️ ${e.title} · du ${longDate(e.date)} au ${longDate(e.dateEnd ?? e.date)}${e.place ? ` · ${e.place}` : ''} · ${whoOf(e.owner, ctx)} (id: ${e.id})`;
  }
  const hour = e.start ? `${e.start}${e.end ? `–${e.end}` : ''}` : 'toute la journée';
  const extra = [e.place, whoOf(e.owner, ctx), e.seriesId ? `se répète${e.repeat && e.repeat !== 'none' ? ` (${{ day: 'chaque jour', week: 'chaque semaine', month: 'chaque mois' }[e.repeat] ?? ''})` : ''}` : '']
    .filter(Boolean).join(' · ');
  return `- ${hour} · ${e.title}${extra ? ` · ${extra}` : ''} (id: ${e.id})`;
}

/** Ce qui tombe entre du et au (inclus), regroupé par jour. */
export function viewAgenda(args, ctx) {
  const today = ctx.today;
  const du = normDate(args.du) || today;
  let au = normDate(args.au) || addDays(du, 13);
  if (au < du) au = du;
  if (au > addDays(du, 400)) au = addDays(du, 400);
  const type = ['rendez-vous', 'vacances', 'anniversaires'].includes(args.type) ? args.type : 'tout';
  const q = fold(args.recherche);

  const days = new Map(); // jour → lignes
  const push = (k, sortKey, line) => {
    if (!days.has(k)) days.set(k, []);
    days.get(k).push([sortKey, line]);
  };
  const stays = [];
  let n = 0;
  for (const e of ctx.events) {
    if (q && !fold(`${e.title} ${e.place ?? ''}`).includes(q)) continue;
    if (e.birthday) {
      if (type !== 'tout' && type !== 'anniversaires') continue;
      for (let y = Number(du.slice(0, 4)); y <= Number(au.slice(0, 4)); y++) {
        const on = birthdayIn(e, y);
        if (on >= du && on <= au && on >= e.date) {
          push(on, '00:00', eventLine(e, ctx, on));
          n++;
        }
      }
    } else if (e.vacation) {
      if (type !== 'tout' && type !== 'vacances') continue;
      if (e.date <= au && (e.dateEnd ?? e.date) >= du) {
        stays.push([e.date, eventLine(e, ctx)]);
        n++;
      }
    } else {
      if (type !== 'tout' && type !== 'rendez-vous') continue;
      if (e.date >= du && e.date <= au) {
        push(e.date, e.start ?? '', eventLine(e, ctx));
        n++;
      }
    }
  }
  // Tâches avec échéance dans la période (pas pour une recherche ciblée par type).
  const tasks = type === 'tout'
    ? ctx.tasks.filter((t) => !t.done && t.due && t.due >= du && t.due <= au && (!q || fold(t.title).includes(q)))
    : [];
  for (const t of tasks) push(t.due, `~${t.time ?? ''}`, `- ☐ tâche : ${t.title}${t.time ? ` à ${t.time}` : ''} · ${whoOf(t.owner, ctx)} (id: ${t.id})`);

  const head = `Agenda du ${longDate(du)} au ${longDate(au)}${q ? ` (recherche « ${args.recherche} »)` : ''} — aujourd’hui : ${longDate(today)}.`;
  if (!n && !tasks.length) return `${head}\nRien de prévu sur cette période${q ? ' pour cette recherche' : ''}.`;
  const out = [head];
  if (stays.length) {
    out.push('', 'Vacances / séjours :', ...stays.sort((a, b) => a[0].localeCompare(b[0])).map((s) => s[1]));
  }
  let lines = 0;
  for (const k of [...days.keys()].sort()) {
    if (lines > 120) {
      out.push('', '… (liste coupée : réduis la période)');
      break;
    }
    out.push('', `${when(k, today)} :`);
    for (const [, line] of days.get(k).sort((a, b) => a[0].localeCompare(b[0]))) {
      out.push(line);
      lines++;
    }
  }
  return out.join('\n');
}

// --- Écriture : rendez-vous, vacances, anniversaires ---

const ok = (text, extra = {}) => ({ ok: true, text, ...extra });
const fail = (text) => ({ ok: false, text });

/**
 * Prépare l'ajout : { ok, text, docs: [fiches à créer], seriesId? } ou { ok: false, text }.
 * Les fiches n'ont pas encore createdBy/createdAt/seriesId (ajoutés à l'écriture).
 */
export function buildEvents(args, ctx) {
  const type = args.type === 'vacances' || args.type === 'anniversaire' ? args.type : 'rendez-vous';
  const title = clip(args.titre, 80);
  if (!title) return fail('Il manque le titre.');

  if (type === 'anniversaire') {
    // La date est la date de naissance (année inconnue : l'année en cours, comme l'app).
    let raw = String(args.date ?? '').trim();
    if (/^\d{2}-\d{2}$/.test(raw)) raw = `${ctx.today.slice(0, 4)}-${raw}`;
    const date = normDate(raw);
    if (!date) return fail('Date de naissance invalide : AAAA-MM-JJ (ou MM-JJ si l’année est inconnue).');
    const owner = ownerOf(args.pour, ctx, 'both');
    if (owner === undefined) return fail(`Personne inconnue. ${pourHelp(ctx)}.`);
    const doc = { title, date, start: null, end: null, place: '', owner, birthday: true, vacation: false, dateEnd: null };
    const next = birthdayIn(doc, Number(ctx.today.slice(0, 4))) >= ctx.today
      ? birthdayIn(doc, Number(ctx.today.slice(0, 4)))
      : birthdayIn(doc, Number(ctx.today.slice(0, 4)) + 1);
    const a = age(doc, next);
    return ok(`🎂 Anniversaire de ${title} ajouté (revient chaque année). Prochain : ${longDate(next)}${a ? `, ${a}` : ''}.`, { docs: [doc] });
  }

  const date = normDate(args.date);
  if (!date) return fail('Date invalide : utilise AAAA-MM-JJ.');
  const owner = ownerOf(args.pour, ctx, ctx.uid);
  if (owner === undefined) return fail(`Personne inconnue. ${pourHelp(ctx)}.`);
  const place = clip(args.lieu, 80);

  if (type === 'vacances') {
    const dateEnd = normDate(args.date_fin);
    if (!dateEnd) return fail('Pour des vacances, il faut date (premier jour) et date_fin (dernier jour), en AAAA-MM-JJ.');
    if (dateEnd < date) return fail('date_fin est avant date.');
    const doc = { title, date, start: null, end: null, place, owner, birthday: false, vacation: true, dateEnd };
    return ok(`🏖️ ${title} ajouté : du ${longDate(date)} au ${longDate(dateEnd)}${place ? ` · ${place}` : ''} · ${whoOf(owner, ctx)}.`, { docs: [doc] });
  }

  const start = normTime(args.heure);
  const end = normTime(args.heure_fin);
  if (start === undefined || end === undefined) return fail('Heure invalide : utilise HH:MM (ex. 18:30).');
  if (start && end && end <= start) return fail('heure_fin doit être après heure.');
  let remind = 60;
  if (args.rappel_minutes !== undefined && args.rappel_minutes !== null && args.rappel_minutes !== '') {
    remind = Math.round(Number(args.rappel_minutes));
    if (!Number.isFinite(remind) || remind < 0 || remind > 10080) return fail('rappel_minutes : entre 0 (aucun) et 10080 (une semaine).');
  }
  const doc = { title, date, start: start ?? null, end: (start && end) || null, place, owner, birthday: false, vacation: false, dateEnd: null, remind };

  const repeat = REPEAT[fold(args.repeter)] ?? 'none';
  const desc = `${title} · ${longDate(date)}${start ? ` à ${start}${end ? `–${end}` : ''}` : ' (toute la journée)'}${place ? ` · ${place}` : ''} · ${whoOf(owner, ctx)}`;
  if (repeat === 'none') {
    // Déjà là (l'assistant a réessayé) : on ne crée pas de doublon.
    const twin = ctx.events.find((e) => !e.birthday && !e.vacation && e.date === date && (e.start ?? null) === doc.start && fold(e.title) === fold(title));
    if (twin) return ok(`Déjà dans l’agenda : ${desc} (id: ${twin.id}). Rien ajouté.`, { docs: [] });
    return ok(`📅 Ajouté : ${desc}.${remind ? ` Rappel ${remind >= 60 && remind % 60 === 0 ? `${remind / 60} h` : `${remind} min`} avant.` : ''}`, { docs: [doc] });
  }
  const until = normDate(args.jusqu_au) || defaultUntil(date, repeat);
  if (until < date) return fail('jusqu_au est avant la date.');
  const dates = repeatDates(date, repeat, until);
  if (dates.length > MAX_DATES) return fail(`Trop de dates (plus de ${MAX_DATES}) : choisis une fin plus proche.`);
  if (!dates.length) return fail('Aucune date dans cette période.');
  const label = { day: 'chaque jour', week: 'chaque semaine', month: 'chaque mois' }[repeat];
  return ok(`🔁 Ajouté ${label} jusqu’au ${longDate(until)} (${dates.length} dates) : ${desc}.`, {
    docs: dates.map((k) => ({ ...doc, date: k, repeat })),
    series: true,
  });
}

/**
 * Prépare une modification : { ok, text, ids: [fiches à modifier], patch } ou { ok: false, text }.
 * toute_la_serie : même retouche sur toutes les dates (la date de chacune reste la sienne).
 */
export function patchEvents(args, ctx) {
  const e = ctx.events.find((x) => x.id === args.id);
  if (!e) return fail('Rendez-vous introuvable : utilise un id donné par agenda_voir.');
  const patch = {};
  if (args.titre !== undefined) {
    const t = clip(args.titre, 80);
    if (!t) return fail('Le titre ne peut pas être vide.');
    patch.title = t;
  }
  if (args.lieu !== undefined && !e.birthday) patch.place = clip(args.lieu, 80);
  if (args.pour !== undefined) {
    const o = ownerOf(args.pour, ctx, undefined);
    if (o === undefined) return fail(`Personne inconnue. ${pourHelp(ctx)}.`);
    patch.owner = o;
  }
  const whole = !!args.toute_la_serie && !!e.seriesId;
  if (args.date !== undefined) {
    if (whole) return fail('On ne peut pas changer la date de toute une série d’un coup : modifie une date à la fois, ou supprime et recrée la série.');
    const d = normDate(args.date);
    if (!d) return fail('Date invalide : AAAA-MM-JJ.');
    patch.date = d;
  }
  if (!e.birthday && !e.vacation) {
    if (args.heure !== undefined) {
      const s = normTime(args.heure);
      if (s === undefined) return fail('Heure invalide : HH:MM.');
      patch.start = s;
      if (!s) patch.end = null;
    }
    if (args.heure_fin !== undefined) {
      const f = normTime(args.heure_fin);
      if (f === undefined) return fail('Heure de fin invalide : HH:MM.');
      patch.end = f;
    }
    const s = 'start' in patch ? patch.start : e.start;
    const f = 'end' in patch ? patch.end : e.end;
    if (f && (!s || f <= s)) return fail('heure_fin doit être après heure.');
    if (args.rappel_minutes !== undefined && args.rappel_minutes !== null && args.rappel_minutes !== '') {
      const r = Math.round(Number(args.rappel_minutes));
      if (!Number.isFinite(r) || r < 0 || r > 10080) return fail('rappel_minutes : entre 0 et 10080.');
      patch.remind = r;
    }
  }
  if (e.vacation && args.date_fin !== undefined) {
    const d = normDate(args.date_fin);
    if (!d) return fail('date_fin invalide : AAAA-MM-JJ.');
    patch.dateEnd = d;
  }
  if (e.vacation && (patch.dateEnd ?? e.dateEnd) < (patch.date ?? e.date)) return fail('date_fin est avant date.');
  if (!Object.keys(patch).length) return fail('Rien à changer : indique au moins un champ (titre, date, heure, heure_fin, lieu, pour, rappel_minutes, date_fin).');

  const ids = whole ? ctx.events.filter((x) => x.seriesId === e.seriesId).map((x) => x.id) : [e.id];
  const after = { ...e, ...patch };
  const google = e.gcalId ? ' ⚠️ Il est aussi dans Google Agenda : là-bas, il faut le changer à la main.' : '';
  return ok(`✏️ Modifié${whole ? ` (${ids.length} dates de la série)` : ''} :\n${eventLine(after, ctx, after.birthday ? birthdayIn(after, Number(ctx.today.slice(0, 4))) : undefined)}${google}`, { ids, patch });
}

/** Prépare une suppression : { ok, text, ids } ou { ok: false, text }. */
export function deleteEvents(args, ctx) {
  const e = ctx.events.find((x) => x.id === args.id);
  if (!e) return fail('Rendez-vous introuvable : utilise un id donné par agenda_voir.');
  const portee = e.seriesId && ['suivants', 'serie'].includes(args.portee) ? args.portee : 'celui_ci';
  const ids = portee === 'serie'
    ? ctx.events.filter((x) => x.seriesId === e.seriesId).map((x) => x.id)
    : portee === 'suivants'
      ? ctx.events.filter((x) => x.seriesId === e.seriesId && x.date >= e.date).map((x) => x.id)
      : [e.id];
  const what = e.birthday ? `l’anniversaire de ${e.title}` : e.vacation ? `${e.title} (vacances)` : `${e.title} du ${longDate(e.date)}`;
  const scope = portee === 'serie' ? ` et toute sa série (${ids.length} dates)` : portee === 'suivants' ? ` et les suivants (${ids.length} dates)` : '';
  const google = e.gcalId ? ' ⚠️ Il était aussi dans Google Agenda : là-bas, il faut le supprimer à la main.' : '';
  return ok(`🗑️ Supprimé : ${what}${scope}.${google}`, { ids });
}

// --- Tâches ---

function listOf(arg, ctx) {
  const lists = ctx.lists ?? [];
  if (arg === undefined || arg === null || arg === '') return lists[0]?.id ?? 'maison';
  const a = fold(arg);
  return lists.find((l) => fold(l.id) === a || fold(l.name) === a || fold(l.name).startsWith(a))?.id;
}

function taskLine(t, ctx) {
  const list = (ctx.lists ?? []).find((l) => l.id === t.list)?.name;
  const due = t.due ? `${t.due < ctx.today && !t.done ? '⚠️ en retard, ' : ''}pour ${when(t.due, ctx.today)}${t.time ? ` à ${t.time}` : ''}` : 'sans date';
  return `- ${t.done ? '☑' : '☐'} ${t.title} · ${due} · ${whoOf(t.owner, ctx)}${list ? ` · ${list}` : ''} (id: ${t.id})`;
}

export function listTasks(args, ctx) {
  const etat = ['faites', 'toutes'].includes(args.etat) ? args.etat : 'a_faire';
  const q = fold(args.recherche);
  const list = args.liste ? listOf(args.liste, ctx) : null;
  const items = ctx.tasks
    .filter((t) => (etat === 'toutes' ? true : etat === 'faites' ? t.done : !t.done))
    .filter((t) => !q || fold(t.title).includes(q))
    .filter((t) => !list || t.list === list)
    .sort((a, b) => (etat === 'faites' ? String(b.doneOn ?? '').localeCompare(String(a.doneOn ?? '')) : (a.due ?? '9999').localeCompare(b.due ?? '9999')));
  const label = etat === 'faites' ? 'faites' : etat === 'toutes' ? '' : 'à faire';
  if (!items.length) return `Aucune tâche ${label}${q ? ` pour « ${args.recherche} »` : ''}.`;
  const lists = (ctx.lists ?? []).map((l) => l.name).join(', ');
  return [`${items.length} tâche(s) ${label}${q ? ` pour « ${args.recherche} »` : ''} (listes : ${lists}) :`, ...items.slice(0, 80).map((t) => taskLine(t, ctx))]
    .concat(items.length > 80 ? ['… (liste coupée)'] : []).join('\n');
}

export function buildTask(args, ctx) {
  const title = clip(args.titre, 80);
  if (!title) return fail('Il manque le titre.');
  const due = normDate(args.echeance);
  if (due === undefined) return fail('Échéance invalide : AAAA-MM-JJ.');
  const time = normTime(args.heure);
  if (time === undefined) return fail('Heure invalide : HH:MM.');
  const owner = ownerOf(args.pour, ctx, ctx.uid);
  if (owner === undefined) return fail(`Personne inconnue. ${pourHelp(ctx)}.`);
  const list = listOf(args.liste, ctx);
  if (!list) return fail(`Liste inconnue. Listes : ${(ctx.lists ?? []).map((l) => l.name).join(', ')}.`);
  const twin = ctx.tasks.find((t) => !t.done && fold(t.title) === fold(title) && (t.due ?? null) === (due ?? null));
  if (twin) return ok(`Déjà dans les tâches à faire : ${taskLine(twin, ctx).slice(2)}. Rien ajouté.`, { doc: null });
  const doc = { title, list, due: due ?? null, time: (due && time) || null, owner };
  return ok(`☐ Tâche ajoutée : ${taskLine({ ...doc, id: '…', done: false }, ctx).slice(4).replace(/ \(id: …\)$/, '')}.`, { doc });
}

export function patchTask(args, ctx) {
  const t = ctx.tasks.find((x) => x.id === args.id);
  if (!t) return fail('Tâche introuvable : utilise un id donné par agenda_taches.');
  if (args.supprimer === true) return ok(`🗑️ Tâche supprimée : ${t.title}.`, { remove: true });
  const patch = {};
  if (args.faite !== undefined) {
    patch.done = !!args.faite;
    patch.doneOn = args.faite ? ctx.today : null;
  }
  if (args.titre !== undefined) {
    const s = clip(args.titre, 80);
    if (!s) return fail('Le titre ne peut pas être vide.');
    patch.title = s;
  }
  if (args.echeance !== undefined) {
    const d = normDate(args.echeance);
    if (d === undefined) return fail('Échéance invalide : AAAA-MM-JJ (vide pour sans date).');
    patch.due = d;
    if (!d) patch.time = null;
  }
  if (args.heure !== undefined) {
    const h = normTime(args.heure);
    if (h === undefined) return fail('Heure invalide : HH:MM.');
    patch.time = ('due' in patch ? patch.due : t.due) ? h : null;
  }
  if (args.pour !== undefined) {
    const o = ownerOf(args.pour, ctx, undefined);
    if (o === undefined) return fail(`Personne inconnue. ${pourHelp(ctx)}.`);
    patch.owner = o;
  }
  if (args.liste !== undefined) {
    const l = listOf(args.liste, ctx);
    if (!l) return fail(`Liste inconnue. Listes : ${(ctx.lists ?? []).map((x) => x.name).join(', ')}.`);
    patch.list = l;
  }
  if (!Object.keys(patch).length) return fail('Rien à changer.');
  const after = { ...t, ...patch };
  return ok(`${patch.done === true ? '✅ Cochée' : patch.done === false ? '↩️ Remise à faire' : '✏️ Modifiée'} : ${taskLine(after, ctx).slice(2)}`, { patch });
}

// --- Échéances (abonnements, contrats…) ---

const KIND = { abo: 'abonnement', assurance: 'assurance', contrat: 'contrat', entretien: 'entretien', admin: 'papiers' };

export function listDeadlines(args, ctx) {
  const months = Math.min(Math.max(Number(args.mois) || 12, 1), 36);
  const limit = addMonths(ctx.today, months);
  const rows = ctx.deadlines.map((d) => {
    const next = deadlineNext(d, ctx.today);
    const cancel = d.notice ? addDays(addMonths(next, -d.notice), -1) : null;
    return { d, next, cancel, key: cancel && cancel >= ctx.today ? cancel : next };
  }).filter((r) => r.key <= limit).sort((a, b) => a.key.localeCompare(b.key));
  if (!rows.length) return `Aucune échéance dans les ${months} prochains mois.`;
  let perYear = 0;
  for (const { d } of rows) if (d.amount && (d.kind === 'abo' || d.kind === 'assurance' || d.kind === 'contrat')) perYear += d.per === 'year' ? d.amount : d.amount * 12;
  return [`Échéances des ${months} prochains mois (abonnements, assurances, contrats, entretien, papiers) :`,
    ...rows.map(({ d, next, cancel }) => `- ${d.title}${d.provider ? ` (${d.provider})` : ''} · ${KIND[d.kind] ?? d.kind}`
      + `${d.amount ? ` · ${d.amount} CHF/${d.per === 'year' ? 'an' : 'mois'}` : ''}`
      + ` · ${d.kind === 'entretien' || d.kind === 'admin' ? 'à faire le' : 'échéance le'} ${dayLabel(next)} ${next.slice(0, 4)}`
      + `${cancel && cancel >= ctx.today ? ` · ⚠️ résilier au plus tard le ${dayLabel(cancel)} ${cancel.slice(0, 4)}` : ''}`
      + `${d.note ? ` · note : ${clip(d.note, 120)}` : ''}`),
    perYear ? `\nCoût annuel de ces abonnements/contrats : environ ${Math.round(perYear)} CHF.` : '',
  ].join('\n').trim();
}
