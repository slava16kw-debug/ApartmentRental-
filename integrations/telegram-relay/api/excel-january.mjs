export async function relayExcel(req, res, path) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method !== 'GET') return res.status(405).end();
  const key = req.headers.authorization;
  if (typeof key !== 'string' || !/^Bearer [a-f0-9]{64}$/.test(key)) return res.status(403).end();
  const { RENTAL_SITE_ORIGIN: origin, RENTAL_SITE_SERVICE_TOKEN: serviceToken } = process.env;
  if (!origin || !serviceToken) return res.status(503).end();
  try {
    const response = await fetch(new URL(path, origin), {
      headers: { Authorization: key, 'OAI-Sites-Authorization': 'Bearer ' + serviceToken },
      redirect: 'error', signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return res.status(response.status === 403 ? 403 : 503).end();
    return res.status(200).json(await response.json());
  } catch { return res.status(503).end(); }
}

export default function handler(req, res) {
  return relayExcel(req, res, '/api/excel-january');
}
