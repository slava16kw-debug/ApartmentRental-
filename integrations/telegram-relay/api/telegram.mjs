import { timingSafeEqual } from 'node:crypto';

function equal(value, expected) {
  if (typeof value !== 'string' || typeof expected !== 'string' || !expected) return false;
  const input = Buffer.from(value);
  const key = Buffer.from(expected);
  return input.length === key.length && timingSafeEqual(input, key);
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).end();
  const secret = process.env.TELEGRAM_RELAY_SECRET;
  if (!equal(req.headers['x-telegram-bot-api-secret-token'], secret)) return res.status(403).end();
  const origin = process.env.RENTAL_SITE_ORIGIN;
  const serviceToken = process.env.RENTAL_SITE_SERVICE_TOKEN;
  if (!origin || !serviceToken) return res.status(503).end();
  try {
    const body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
    if (!body || Buffer.byteLength(body) > 96_000) return res.status(413).end();
    const response = await fetch(new URL('/api/telegram/webhook', origin), {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        'OAI-Sites-Authorization': 'Bearer ' + serviceToken,
        'X-Telegram-Bot-Api-Secret-Token': secret,
      },
      body,
      signal: AbortSignal.timeout(12000),
    });
    return res.status(response.ok ? 200 : 503).end();
  } catch {
    return res.status(503).end();
  }
}
