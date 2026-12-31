/**
 * Connects Telegram to the deployed Worker.
 *   npm run connect -- https://smile-pushup-bot.YOUR-NAME.workers.dev
 *
 * Run this yourself in a terminal. It asks for the bot token without showing
 * it, stores it as a Cloudflare secret, and writes it nowhere else.
 */
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';

const url = process.argv[2];
if (!/^https:\/\/[^\s/]+\/?$/.test(url || '')) {
  fail('Add your Worker address: npm run connect -- https://smile-pushup-bot.YOUR-NAME.workers.dev');
}
if (!process.stdin.isTTY) fail('Run this yourself in a terminal, so you can type the token.');

const token = (await askHidden('Bot token from @BotFather (typing stays hidden): ')).trim();
const me = await telegram('getMe', {});
console.log(`Found @${me.username}.`);

const secret = randomBytes(32).toString('hex');
putSecret('BOT_TOKEN', token);
putSecret('WEBHOOK_SECRET', secret);
await telegram('setWebhook', {
  url,
  secret_token: secret,
  allowed_updates: ['message', 'callback_query'],
});
console.log(`Connected. Send /start to @${me.username} to test it.`);

function putSecret(name, value) {
  const r = spawnSync('npx', ['wrangler', 'secret', 'put', name], {
    input: value,
    stdio: ['pipe', 'inherit', 'inherit'],
    shell: process.platform === 'win32',
  });
  if (r.status !== 0) fail(`Could not save ${name}. Is the Worker deployed?`);
}

async function telegram(method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = await res.json();
  if (!body.ok) fail(`Telegram said: ${body.description}`);
  return body.result;
}

function askHidden(question) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl.question(question, (answer) => {
      rl.close();
      console.log();
      resolve(answer);
    });
    rl._writeToOutput = () => {};
  });
}

function fail(message) {
  console.error(message);
  process.exit(1);
}
