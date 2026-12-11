// Tests de Coco WhatsApp (sans réseau) : node --test test/whatsapp.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { converse, LLM_TOOLS, parseWebhook, signatureOk, systemPrompt } from '../whatsapp.js';

test('signature Meta (X-Hub-Signature-256)', () => {
  const raw = Buffer.from('{"entry":[]}');
  const sig = `sha256=${createHmac('sha256', 'cle').update(raw).digest('hex')}`;
  assert.equal(signatureOk(raw, sig, 'cle'), true);
  assert.equal(signatureOk(raw, sig, 'autre'), false);
  assert.equal(signatureOk(Buffer.from('{"entry":[1]}'), sig, 'cle'), false);
  assert.equal(signatureOk(raw, undefined, 'cle'), false);
  assert.equal(signatureOk(raw, 'sha256=abc', 'cle'), false);
});

test('lecture d’une notification Meta : texte, transféré, légende, vocal, statuts ignorés', () => {
  const body = {
    object: 'whatsapp_business_account',
    entry: [{
      changes: [
        {
          value: {
            contacts: [{ wa_id: '41790000000', profile: { name: 'David' } }],
            messages: [
              { id: 'wamid.1', from: '41790000000', timestamp: '1796990000', type: 'text', text: { body: 'dentiste mardi 9h' } },
              { id: 'wamid.2', from: '41790000000', timestamp: '1796990001', type: 'text', text: { body: 'Sortie piscine jeudi' }, context: { forwarded: true } },
              { id: 'wamid.3', from: '41790000000', timestamp: '1796990002', type: 'image', image: { caption: 'Réunion parents 18h lundi' } },
              { id: 'wamid.4', from: '41790000000', timestamp: '1796990003', type: 'audio', audio: { id: 'x' } },
            ],
          },
        },
        { value: { statuses: [{ id: 'wamid.0', status: 'read' }] } },
      ],
    }],
  };
  const ms = parseWebhook(body);
  assert.equal(ms.length, 4);
  assert.deepEqual(ms[0], { id: 'wamid.1', from: '41790000000', name: 'David', type: 'text', text: 'dentiste mardi 9h', forwarded: false, at: 1796990000000 });
  assert.equal(ms[1].forwarded, true);
  assert.equal(ms[2].text, 'Réunion parents 18h lundi');
  assert.equal(ms[3].text, '');
  assert.deepEqual(parseWebhook({}), []);
});

test('les 8 outils MCP sont donnés au modèle', () => {
  assert.equal(LLM_TOOLS.length, 8);
  assert.ok(LLM_TOOLS.every((t) => t.type === 'function' && t.function.parameters.type === 'object'));
  const p = systemPrompt({ me: 'Karin', other: 'David', today: '2026-12-11', now: '14:05' });
  assert.match(p, /vendredi 11 décembre 2026, il est 14:05/);
  assert.match(p, /« moi » = Karin, « David » = David/);
});

test('conversation : outil appelé puis réponse', async () => {
  const calls = [];
  const script = [
    { content: '', tool_calls: [{ id: 'c1', function: { name: 'agenda_ajouter', arguments: '{"titre":"Dentiste","date":"2026-12-15","heure":"09:00"}' } }] },
    { content: '✅ Ajouté : *Dentiste*, mardi 15 décembre à 9 h' },
  ];
  const seen = [];
  const reply = await converse({
    system: 'sys',
    history: [{ role: 'user', content: 'avant' }, { role: 'assistant', content: 'ok' }],
    text: 'dentiste mardi 9h',
    llm: async (messages) => {
      seen.push(messages.length);
      return script.shift();
    },
    exec: async (name, args) => {
      calls.push([name, args]);
      return '📅 Ajouté : Dentiste · mardi 15 décembre 2026 à 09:00';
    },
  });
  assert.equal(reply, '✅ Ajouté : *Dentiste*, mardi 15 décembre à 9 h');
  assert.deepEqual(calls, [['agenda_ajouter', { titre: 'Dentiste', date: '2026-12-15', heure: '09:00' }]]);
  assert.deepEqual(seen, [4, 6]); // système + 2 d'historique + message, puis + appel + résultat
});

test('conversation : arguments illisibles et outil en erreur ne cassent rien', async () => {
  const script = [
    { tool_calls: [{ id: 'c1', function: { name: 'agenda_voir', arguments: '{pas du json' } }] },
    { content: 'Rien de prévu.' },
  ];
  const reply = await converse({
    system: 's', history: [], text: 'demain ?',
    llm: async () => script.shift(),
    exec: async () => { throw new Error('boum'); },
  });
  assert.equal(reply, 'Rien de prévu.');
});
