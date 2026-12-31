/**
 * Smile push-up bot on Cloudflare Workers.
 *
 * fetch():     Telegram calls this the moment someone writes or taps.
 * scheduled(): runs every minute from 9am to 9:59pm Singapore time and sends
 *              whatever is due.
 */

// Singapore time, 24-hour clock. If you move these outside 9am to 9:59pm,
// change the cron in wrangler.toml too (it is in UTC, 8 hours behind).
const REMIND_AT = '09:00';
const FIRST_PING_AT = '10:30';
const LAST_PING_AT = '21:30';
const PING_EVERY_MINUTES = 60;
const PINGS_FOR_OTHERS = 1; // Follow-ups a day for everyone except the owner.
const MAX_PEOPLE = 50;
const PEOPLE_PER_RUN = 15; // Keeps each run inside the free plan's limits.

const DONE_BUTTON = '✅ I have done it';
const CONDITION = 'It only counts if you can see yourself: use a mirror or your front camera.';

const WELCOME = `Welcome to the smile gym! Every day at ${REMIND_AT} Singapore time, I will ask you for 3 smile push-ups. Tap the button when you are done. Send /stop to leave anytime.

Why smile push-ups? Ajahn Brahm explains here, from 1:29: https://www.youtube.com/watch?v=7pzD6thDYsA&t=89s`;

const HELP = `Every day at ${REMIND_AT} Singapore time, I ask you for 3 smile push-ups. Tap the button when you are done, or send me any message.

/start to join
/stop to leave
/help to see this again`;

const LINES = [
  'Gym time. Two fingers, corners of mouth, lift. x3',
  'Leg day is cancelled. Face day is not.',
  '3 reps. No equipment. No excuses.',
  'Smallest workout of the day. Lift, hold, release. x3',
  'Your personal trainer says: corners up. x3',
  'Warm up: one breath. Workout: one smile. x3',
  'No membership needed. Two fingers, three lifts.',
];

const PINGS = [
  'Still waiting on those 3 smile push-ups.',
  'Your face has skipped the gym. Two fingers, lift. x3',
  'Five seconds, then I will leave you alone.',
  'Corners of the mouth are still down here. x3',
];

export default {
  async fetch(request, env) {
    if (request.method !== 'POST') return new Response('Smile push-up bot is running.');
    // Only Telegram knows this secret. Refuse if it was never set.
    const secret = request.headers.get('X-Telegram-Bot-Api-Secret-Token');
    if (!env.WEBHOOK_SECRET || secret !== env.WEBHOOK_SECRET) {
      return new Response('Forbidden', { status: 403 });
    }
    try {
      await handleUpdate(env, await request.json());
    } catch (e) {
      console.error(e.message);
    }
    // Always 200, or Telegram keeps resending the same update.
    return new Response('ok');
  },

  async scheduled(event, env) {
    await sendAllDue(env);
  },
};

async function handleUpdate(env, update) {
  const tap = update.callback_query;
  // For a button tap, this is the reminder that the button sits under.
  const message = update.message || tap?.message;
  if (!message || message.chat.type !== 'private') return;
  const id = String(message.chat.id);
  const text = tap ? '' : message.text || '';

  await guard(env, id, async () => {
    if (/^\/start\b/.test(text)) return join(env, id);
    if (/^\/stop\b/.test(text)) return leave(env, id);
    if (/^\/help\b/.test(text)) return say(env, id, HELP);

    // One statement, so a double tap can only count once.
    const t = clock();
    const counted = await env.DB.prepare(
      'UPDATE people SET done_day = ?1 WHERE id = ?2 AND sent_day = ?1 AND done_day <> ?1 AND sent_at <= ?3',
    ).bind(t.today, id, message.date).run();
    const isNew = counted.meta.changes === 1;

    if (tap) await answerTap(env, tap, isNew);
    if (isNew) await say(env, id, `Counted. See you tomorrow at ${REMIND_AT}.`);
  });
}

async function join(env, id) {
  const added = await env.DB.prepare(
    'INSERT OR IGNORE INTO people (id) SELECT ?1 WHERE (SELECT COUNT(*) FROM people) < ?2',
  ).bind(id, MAX_PEOPLE).run();
  if (added.meta.changes === 0) {
    const already = await env.DB.prepare('SELECT 1 FROM people WHERE id = ?').bind(id).first();
    await say(env, id, already ? 'You are already in the smile gym.' : 'Sorry, the smile gym is full right now.');
    return;
  }
  await say(env, id, WELCOME);
  const t = clock();
  if (t.open) await sendDue(env, { id, sent_day: '', done_day: '', pings: 0 }, t);
}

async function leave(env, id) {
  await env.DB.prepare('DELETE FROM people WHERE id = ?').bind(id).run();
  await say(env, id, 'You are out, no more reminders. Send /start to come back.');
}

async function sendAllDue(env) {
  const t = clock();
  if (!t.open) return;
  const { results } = await env.DB.prepare(
    `SELECT id, sent_day, done_day, pings FROM people
     WHERE sent_day <> ?1
        OR (done_day <> ?1 AND pings < CASE WHEN id = ?2 THEN ?3 ELSE ?4 END)
     ORDER BY RANDOM() LIMIT ?5`,
  ).bind(t.today, owner(env), pingsDue(t.now), Math.min(pingsDue(t.now), PINGS_FOR_OTHERS), PEOPLE_PER_RUN).all();

  await Promise.all(results.map((p) => guard(env, p.id, () => sendDue(env, p, t))));
}

/** Sends one person today's reminder, or a ping if one is due. */
async function sendDue(env, person, t) {
  const due = person.id === owner(env) ? pingsDue(t.now) : Math.min(pingsDue(t.now), PINGS_FOR_OTHERS);
  const first = person.sent_day !== t.today;

  // Claim it before sending, so two runs can never send the same thing.
  const claim = first
    ? env.DB.prepare('UPDATE people SET sent_day = ?1, sent_at = ?2, pings = ?3 WHERE id = ?4 AND sent_day <> ?1')
      .bind(t.today, t.seconds - 30, due, person.id)
    : env.DB.prepare('UPDATE people SET pings = ?2 WHERE id = ?3 AND done_day <> ?1 AND pings < ?2')
      .bind(t.today, due, person.id);
  if ((await claim.run()).meta.changes !== 1) return;

  try {
    if (first) {
      const stickers = JSON.parse(env.STICKER_IDS || '[]');
      if (stickers.length) {
        // Someone's first ever sticker is always the first in the list. After that, they alternate by day.
        const pick = person.sent_day ? t.dayNumber % stickers.length : 0;
        await telegram(env, 'sendSticker', { chat_id: person.id, sticker: stickers[pick] });
      }
      await say(env, person.id, `${LINES[t.dayNumber % LINES.length]}\n\n${CONDITION}`, true);
    } else {
      await say(env, person.id, `${PINGS[(due - 1) % PINGS.length]}\n\n${CONDITION}`, true);
    }
  } catch (e) {
    // Undo the claim, so the next run tries again.
    await env.DB.prepare('UPDATE people SET sent_day = ?, pings = ? WHERE id = ?')
      .bind(person.sent_day, person.pings, person.id).run();
    throw e;
  }
}

/** Shows a small pop-up straight away, then removes the button. Failing here is harmless. */
async function answerTap(env, tap, isNew) {
  const calls = [
    telegram(env, 'answerCallbackQuery', {
      callback_query_id: tap.id,
      text: isNew ? 'Nice reps! 😄' : 'Nothing to count right now.',
    }),
    telegram(env, 'editMessageReplyMarkup', {
      chat_id: tap.message.chat.id,
      message_id: tap.message.message_id,
    }),
  ];
  for (const r of await Promise.allSettled(calls)) {
    if (r.status === 'rejected') console.log(r.reason.message);
  }
}

/** One person's error must not stop the others. Removes anyone who blocked the bot. */
async function guard(env, id, action) {
  try {
    await action();
  } catch (e) {
    if (/blocked by the user|user is deactivated/.test(e.message)) {
      await env.DB.prepare('DELETE FROM people WHERE id = ?').bind(id).run();
    } else {
      console.error(e.message);
    }
  }
}

function say(env, id, text, withButton = false) {
  return telegram(env, 'sendMessage', {
    chat_id: id,
    text,
    ...(withButton && {
      reply_markup: { inline_keyboard: [[{ text: DONE_BUTTON, callback_data: 'done' }]] },
    }),
  });
}

async function telegram(env, method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = await res.json();
  if (!body.ok) throw new Error(`Telegram ${method}: ${body.description}`);
  return body.result;
}

function owner(env) {
  return String(env.OWNER_ID || '');
}

/** How many pings should have gone out by this time of day. */
function pingsDue(now) {
  const first = minutes(FIRST_PING_AT);
  return now < first ? 0 : Math.floor((now - first) / PING_EVERY_MINUTES) + 1;
}

function minutes(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

/** Singapore date and time, and whether reminders can go out now. */
function clock() {
  const local = new Date(Date.now() + 8 * 3600 * 1000);
  const now = local.getUTCHours() * 60 + local.getUTCMinutes();
  return {
    today: local.toISOString().slice(0, 10),
    now,
    dayNumber: Math.floor(local.getTime() / 86400000),
    seconds: Math.floor(Date.now() / 1000),
    // Allow 10 extra minutes so the last ping is not missed.
    open: now >= minutes(REMIND_AT) && now <= minutes(LAST_PING_AT) + 10,
  };
}
