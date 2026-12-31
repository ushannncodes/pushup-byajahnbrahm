import { after, before, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Miniflare } from 'miniflare';
import worker from '../src/index.js';

const OWNER = 1;
let mf, env, sent, blocked, broken;
const realFetch = globalThis.fetch;

before(async () => {
  mf = new Miniflare({ modules: true, script: 'export default {}', d1Databases: ['DB'] });
  const DB = await mf.getD1Database('DB');
  await DB.exec(readFileSync('schema.sql', 'utf8').replace(/--.*$/gm, '').replace(/\s+/g, ' '));
  env = { DB, BOT_TOKEN: 'x', WEBHOOK_SECRET: 's', OWNER_ID: String(OWNER), STICKER_IDS: '["ANIM","STATIC"]' };
  globalThis.fetch = async (url, options) => {
    if (!String(url).startsWith('https://api.telegram.org/')) return realFetch(url, options);
    const method = url.split('/').pop();
    const p = JSON.parse(options.body);
    if (blocked.has(Number(p.chat_id))) return Response.json({ ok: false, description: 'Forbidden: bot was blocked by the user' });
    if (broken) return Response.json({ ok: false, description: 'Bad Gateway' });
    sent.push({ method, to: Number(p.chat_id), text: p.text || p.sticker, button: Boolean(p.reply_markup) });
    return Response.json({ ok: true, result: {} });
  };
});
after(async () => { globalThis.fetch = realFetch; mock.timers.reset(); await mf.dispose(); });
beforeEach(async () => {
  sent = []; blocked = new Set(); broken = false;
  await env.DB.exec('DELETE FROM people');
});

const at = (s) => { mock.timers.reset(); mock.timers.enable({ apis: ['Date'], now: Date.parse(`${s}:00+08:00`) }); };
const now = () => Math.floor(Date.now() / 1000);
const post = (body, secret = 's') => worker.fetch(new Request('https://bot.test/', {
  method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': secret }, body: JSON.stringify(body),
}), env);
const chat = (id) => ({ id, type: 'private' });
const write = (id, text, secret) => post({ update_id: 1, message: { chat: chat(id), date: now(), text } }, secret);
const tap = (id, date = now()) => post({ update_id: 2, callback_query: { id: 'q', message: { chat: chat(id), message_id: 9, date } } });
const cron = () => worker.scheduled({}, env);
const texts = (id) => sent.filter((s) => s.to === id && s.method.startsWith('send')).map((s) => s.text.split('\n')[0]);

test('rejects anyone without the secret', async () => {
  at('2027-01-01T12:00');
  assert.equal((await write(5, '/start', 'wrong')).status, 403);
  assert.equal(sent.length, 0);
});

test('start gives a welcome, sticker and button at once, and one tap counts once', async () => {
  at('2027-01-01T14:00');
  await write(2, '/start');
  assert.equal(texts(2).length, 3);
  assert.match(texts(2)[0], /^Welcome/);
  assert.equal(sent.at(-1).button, true);
  sent = [];
  await Promise.all([tap(2), tap(2)]);
  assert.deepEqual(texts(2), ['Counted. See you tomorrow at 09:00.']);
});

test('help explains the bot to anyone, without counting as done', async () => {
  at('2027-01-01T14:00');
  await write(3, '/help');
  assert.match(texts(3)[0], /^Every day at 09:00/);
  await write(2, '/start');
  sent = [];
  await write(2, '/help');
  assert.equal(texts(2).length, 1);
  await tap(2);
  assert.equal(texts(2)[1], 'Counted. See you tomorrow at 09:00.');
});

test('joining at night waits for the morning', async () => {
  at('2027-01-01T22:30');
  await write(2, '/start');
  assert.equal(texts(2).length, 1);
  at('2027-01-02T09:00');
  await cron();
  assert.equal(texts(2).length, 3);
});

test('owner is pinged hourly to 9:30pm, others once', async () => {
  at('2027-01-01T22:30');
  await write(OWNER, '/start'); await write(2, '/start');
  sent = [];
  for (let m = 9 * 60; m < 22 * 60; m += 1) {
    at(`2027-01-02T${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`);
    await cron();
  }
  assert.equal(texts(OWNER).length, 2 + 12);
  assert.equal(texts(2).length, 2 + 1);
});

test('stickers alternate, and an old button does not count for today', async () => {
  at('2026-12-31T22:30');
  await write(OWNER, '/start');
  at('2027-01-01T09:00'); await cron();
  sent = [];
  at('2027-01-02T09:00'); await cron();
  const yesterday = now();
  at('2027-01-03T09:00'); await cron();
  const stickers = sent.filter((s) => s.method === 'sendSticker').map((s) => s.text);
  assert.deepEqual([...stickers].sort(), ['ANIM', 'STATIC']);
  sent = [];
  await tap(OWNER, yesterday);
  assert.deepEqual(texts(OWNER), []);
});

test('the first sticker is always the first in the list, whichever day someone joins', async () => {
  for (const [id, day] of [[2, '01'], [3, '02']]) {
    at(`2027-01-${day}T14:00`);
    await write(id, '/start');
    assert.equal(sent.find((s) => s.to === id && s.method === 'sendSticker').text, 'ANIM');
  }
  // A failed send must not make someone look new again.
  at('2027-01-03T09:00'); broken = true; await cron();
  broken = false; sent = [];
  at('2027-01-03T09:01'); await cron();
  const day3 = sent.find((s) => s.to === 2 && s.method === 'sendSticker').text;
  at('2027-01-04T09:00'); sent = []; await cron();
  assert.notEqual(sent.find((s) => s.to === 2 && s.method === 'sendSticker').text, day3);
});

test('two runs at once send one reminder', async () => {
  at('2027-01-01T22:30'); await write(2, '/start');
  sent = [];
  at('2027-01-02T09:00');
  await Promise.all([cron(), cron()]);
  assert.equal(texts(2).length, 2);
});

test('retries after a Telegram error, and removes people who left or blocked', async () => {
  at('2027-01-01T22:30');
  await write(2, '/start'); await write(3, '/start'); await write(4, '/start');
  await write(3, '/stop');
  sent = [];
  at('2027-01-02T09:00'); broken = true; await cron();
  assert.equal(sent.length, 0);
  broken = false; blocked.add(4);
  at('2027-01-02T09:01'); await cron();
  assert.equal(texts(2).length, 2);
  assert.equal(texts(3).length, 0);
  const { results } = await env.DB.prepare('SELECT id FROM people').all();
  assert.deepEqual(results.map((r) => r.id), ['2']);
});

test('50 people all get their reminder within a few minutes, and number 51 is told it is full', async () => {
  at('2027-01-01T22:30');
  for (let i = 1; i <= 51; i += 1) await write(100 + i, '/start');
  assert.match(texts(151)[0], /full/);
  sent = [];
  for (const m of ['00', '01', '02', '03']) { at(`2027-01-02T09:${m}`); await cron(); }
  assert.equal(sent.filter((s) => s.method === 'sendSticker').length, 50);
});
