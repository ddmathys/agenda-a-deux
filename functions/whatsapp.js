/**
 * Coco sur WhatsApp : on écrit (ou on transfère un message) au contact « Coco 🐥 »,
 * et c'est ajouté dans Agenda à deux. API officielle WhatsApp Cloud (Meta).
 *
 * - whatsapp (https://agenda-a-deux-dm.web.app/whatsapp) : webhook Meta. Vérifie la signature,
 *   range chaque message dans waInbox/{id} (une seule fois, même si Meta le renvoie) et répond 200 tout de suite.
 * - whatsappReply : traite chaque message rangé : DeepSeek + les mêmes outils que le serveur MCP
 *   (agenda_voir, agenda_ajouter…), puis répond sur WhatsApp.
 *
 * Seuls les numéros liés dans whatsappLinks/{numéro} → { uid } sont servis (David, Karin).
 * Collections serveur seulement (aucune règle client) : whatsappLinks, waInbox, waChats, waUsage.
 */
import { onRequest } from 'firebase-functions/v2/https';
import { onDocumentCreated } from 'firebase-functions/v2/firestore';
import { defineSecret, defineString } from 'firebase-functions/params';
import { logger } from 'firebase-functions';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { TZ, todayZurich } from './lib.js';
import { longDate } from './mcp_tools.js';
import { TOOLS, callTool, loadContext } from './mcp.js';

const REGION = 'europe-west6';
const WA_TOKEN = defineSecret('WA_TOKEN'); // jeton d'accès permanent (utilisateur système Meta)
const WA_APP_SECRET = defineSecret('WA_APP_SECRET'); // clé secrète de l'app Meta : signature des webhooks
const DEEPSEEK_KEY = defineSecret('DEEPSEEK_API_KEY');
const WA_PHONE_ID = defineString('WA_PHONE_ID'); // identifiant du numéro de Coco chez Meta
const WA_VERIFY_TOKEN = defineString('WA_VERIFY_TOKEN'); // mot de passe choisi pour l'abonnement au webhook
const GRAPH = 'https://graph.facebook.com/v21.0';
const DAILY_CAP = 150; // messages par numéro et par jour
const MAX_ROUNDS = 6;
const HISTORY = 12;

const db = () => getFirestore();

// --- Briques pures (testées dans test/whatsapp.test.js) ---

/** Signature Meta : X-Hub-Signature-256 = « sha256= » + HMAC-SHA256(corps brut, clé secrète de l'app). */
export function signatureOk(raw, header, secret) {
  if (!raw || typeof header !== 'string' || !header.startsWith('sha256=') || !secret) return false;
  const want = Buffer.from(createHmac('sha256', secret).update(raw).digest('hex'));
  const got = Buffer.from(header.slice(7));
  return got.length === want.length && timingSafeEqual(got, want);
}

/** Les messages reçus dans une notification Meta : [{ id, from, name, type, text, forwarded, at }]. */
export function parseWebhook(body) {
  const out = [];
  for (const entry of body?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      const v = change?.value;
      if (!v?.messages) continue;
      const names = Object.fromEntries((v.contacts ?? []).map((c) => [c.wa_id, c.profile?.name ?? '']));
      for (const m of v.messages) {
        const text = m.type === 'text' ? m.text?.body
          : m.type === 'image' || m.type === 'video' || m.type === 'document' ? m[m.type]?.caption
            : m.type === 'button' ? m.button?.text
              : m.type === 'interactive' ? (m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title)
                : null;
        out.push({
          id: String(m.id ?? ''),
          from: String(m.from ?? ''),
          name: names[m.from] ?? '',
          type: m.type,
          text: text ? String(text).slice(0, 4000) : '',
          forwarded: !!(m.context?.forwarded || m.context?.frequently_forwarded),
          at: Number(m.timestamp ?? 0) * 1000,
        });
      }
    }
  }
  return out.filter((m) => m.id && m.from);
}

/** Les outils MCP au format « function calling » de DeepSeek / OpenAI. */
export const LLM_TOOLS = TOOLS.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } }));

export function systemPrompt({ me, other, today, now }) {
  return [
    `Tu es Coco 🐥, l’assistant de l’agenda partagé « Agenda à deux » du couple ${me}${other ? ` et ${other}` : ''}, sur WhatsApp. Tu parles avec ${me} (tu le/la tutoies).`,
    `Aujourd’hui : ${longDate(today)}, il est ${now} (heure suisse). Calcule toi-même les dates (« mardi » = le prochain mardi, « demain », « dans 2 semaines »…) au format AAAA-MM-JJ pour les outils.`,
    'Ton rôle n°1 : ne rien laisser oublier. Quand on t’écrit ou te transfère quelque chose de daté (rendez-vous, anniversaire, sortie d’école, réunion, vacances, rappel…), AJOUTE-LE DIRECTEMENT avec agenda_ajouter, sans demander de confirmation. '
      + 'Une chose à faire sans moment précis (acheter, appeler, réserver, courses) → agenda_ajouter_tache (liste Courses pour des courses ; un appel par article).',
    `« pour » : « moi » = ${me}${other ? `, « ${other} » = ${other}` : ''}, « nous » = les deux. Un message transféré d’un groupe (école, famille, amis) concerne en général la famille → « nous », sauf si c’est clairement pour une personne.`,
    'S’il manque l’heure, ajoute sans heure (toute la journée). S’il manque la date et que c’est une chose à faire, crée une tâche sans date. Si c’est vraiment incompréhensible, pose UNE question courte.',
    'Pour modifier ou supprimer : agenda_voir d’abord pour trouver l’id. Avant de SUPPRIMER, demande confirmation (« Je supprime X, d’accord ? ») et attends le « oui ».',
    'Pour les questions (« on a quoi demain ? », « c’est quand l’anniversaire de… ? ») : agenda_voir / agenda_taches, n’invente jamais.',
    'Réponse WhatsApp TRÈS courte : 1 à 3 lignes. Après un ajout : « ✅ Ajouté : *titre*, jour date à heure (pour qui) ». Utilise *gras* (un astérisque), pas de titres, pas de tableaux. Français de Suisse romande.',
  ].join('\n');
}

/**
 * Une conversation : le modèle appelle des outils jusqu'à pouvoir répondre.
 * llm(messages) → message de l'assistant ; exec(name, args) → texte du résultat de l'outil.
 */
export async function converse({ system, history, text, llm, exec }) {
  const messages = [{ role: 'system', content: system }, ...history, { role: 'user', content: text }];
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const msg = await llm(messages);
    if (!msg.tool_calls?.length) return (msg.content ?? '').trim() || 'Hmm, je n’ai pas compris 🤔 Tu peux reformuler ?';
    messages.push({ role: 'assistant', content: msg.content ?? '', tool_calls: msg.tool_calls });
    for (const call of msg.tool_calls) {
      let args = {};
      try {
        args = JSON.parse(call.function?.arguments || '{}');
      } catch {
        /* arguments illisibles : l'outil renverra une erreur claire */
      }
      let out;
      try {
        out = await exec(call.function?.name, args);
      } catch (e) {
        out = `Erreur : ${String(e?.message ?? e)}`;
      }
      messages.push({ role: 'tool', tool_call_id: call.id, content: String(out).slice(0, 6000) });
    }
  }
  return 'Désolé, je me suis un peu emmêlé 😅 Tu peux réessayer plus simplement ?';
}

// --- Réseau ---

async function deepseek(messages) {
  const r = await fetch('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${DEEPSEEK_KEY.value().trim()}` },
    body: JSON.stringify({ model: 'deepseek-chat', temperature: 0.3, max_tokens: 600, messages, tools: LLM_TOOLS }),
    signal: AbortSignal.timeout(45000),
  });
  if (!r.ok) throw new Error(`deepseek ${r.status} ${(await r.text()).slice(0, 200)}`);
  return (await r.json()).choices[0].message;
}

async function graph(body) {
  const r = await fetch(`${GRAPH}/${WA_PHONE_ID.value()}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${WA_TOKEN.value().trim()}` },
    body: JSON.stringify({ messaging_product: 'whatsapp', ...body }),
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) logger.warn('whatsapp send', { status: r.status, body: (await r.text()).slice(0, 300) });
  return r.ok;
}

const send = (to, text, replyTo) => graph({ to, type: 'text', text: { body: text.slice(0, 4000) }, ...(replyTo ? { context: { message_id: replyTo } } : {}) });
const markRead = (id) => graph({ status: 'read', message_id: id });

// --- Webhook ---

export const whatsapp = onRequest(
  { region: REGION, secrets: [WA_APP_SECRET], memory: '256MiB', maxInstances: 3, invoker: 'public' },
  async (req, res) => {
    // Abonnement : Meta vérifie qu'on connaît le mot de passe choisi.
    if (req.method === 'GET') {
      if (req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === WA_VERIFY_TOKEN.value()) {
        return res.status(200).send(String(req.query['hub.challenge'] ?? ''));
      }
      return res.status(403).end();
    }
    if (req.method !== 'POST') return res.status(405).end();
    if (!signatureOk(req.rawBody, req.get('x-hub-signature-256'), WA_APP_SECRET.value().trim())) {
      logger.warn('whatsapp: signature invalide');
      return res.status(401).end();
    }
    for (const m of parseWebhook(req.body)) {
      try {
        // create() échoue si Meta renvoie le même message : traité une seule fois.
        await db().collection('waInbox').doc(m.id.replace(/[^\w.=-]/g, '_')).create({ ...m, receivedAt: FieldValue.serverTimestamp() });
      } catch {
        /* déjà reçu */
      }
    }
    return res.status(200).end(); // toujours vite : Meta renvoie les notifications restées sans réponse
  },
);

export const whatsappReply = onDocumentCreated(
  { document: 'waInbox/{id}', region: REGION, secrets: [WA_TOKEN, DEEPSEEK_KEY], memory: '256MiB', timeoutSeconds: 120, maxInstances: 3 },
  async (event) => {
    const m = event.data?.data();
    if (!m) return;
    const link = await db().collection('whatsappLinks').doc(m.from).get();
    const uid = link.get('uid');
    if (!uid) {
      logger.warn('whatsapp: numéro inconnu', { from: m.from.slice(0, 4) + '…' });
      return;
    }
    await markRead(m.id);
    if (!m.text) {
      await send(m.from, m.type === 'audio'
        ? 'Je ne sais pas encore écouter les vocaux 🙉 Écris-moi le message, ou transfère-le en texte.'
        : 'Je ne lis que le texte pour l’instant 🙂 Écris-moi ce qu’il faut ajouter.', m.id);
      return;
    }

    const now = new Date();
    const today = todayZurich(now);
    // Plafond quotidien par numéro (coût DeepSeek).
    const usage = db().collection('waUsage').doc(`${m.from}-${today}`);
    const n = await db().runTransaction(async (tx) => {
      const s = await tx.get(usage);
      const k = (s.get('n') ?? 0) + 1;
      tx.set(usage, { n: k }, { merge: true });
      return k;
    });
    if (n > DAILY_CAP) {
      if (n === DAILY_CAP + 1) await send(m.from, 'On a beaucoup papoté aujourd’hui 😅 Je reprends demain !', m.id);
      return;
    }

    const ctx = await loadContext(uid);
    if (!ctx) {
      await send(m.from, 'Ton compte n’a pas encore d’agenda : ouvre https://agenda-a-deux-dm.web.app pour le créer ou rejoindre celui de ta moitié.', m.id);
      return;
    }
    const me = ctx.people[uid]?.name ?? 'toi';
    const other = ctx.partner ? ctx.people[ctx.partner]?.name : null;
    const chatRef = db().collection('waChats').doc(m.from);
    const chat = await chatRef.get();
    // Historique court, et seulement s'il est récent (moins de 6 h) : sinon on repart de zéro.
    const recent = (chat.get('updatedAt') ?? 0) > Date.now() - 6 * 3600_000;
    const history = recent ? (chat.get('messages') ?? []) : [];
    const text = m.forwarded ? `[Message transféré]\n${m.text}` : m.text;

    let reply;
    try {
      reply = await converse({
        system: systemPrompt({ me, other, today, now: new Intl.DateTimeFormat('fr-CH', { timeZone: TZ, hour: '2-digit', minute: '2-digit' }).format(now) }),
        history,
        text,
        llm: deepseek,
        exec: async (name, args) => {
          const r = await callTool(name, args, uid, 'whatsapp');
          logger.info('whatsapp tool', { name, uid, ok: !r.isError });
          return r.content?.[0]?.text ?? '';
        },
      });
    } catch (e) {
      logger.error('whatsapp converse', { err: String(e?.stack ?? e) });
      reply = 'Oups, je n’arrive pas à réfléchir pour l’instant 🤕 Réessaie dans une minute.';
    }
    await send(m.from, reply, m.id);
    const messages = [...history, { role: 'user', content: text }, { role: 'assistant', content: reply }].slice(-HISTORY);
    await chatRef.set({ messages, updatedAt: Date.now() });
  },
);
