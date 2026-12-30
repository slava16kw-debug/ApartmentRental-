import { today } from '../src/domain.js';

const date = '2027-01-01';
const syncStart = '2026-12';
const properties = new Set(['p231', 'p741', 'p17']);
const types = new Set(['water', 'gas', 'power']);
const headers = { 'Cache-Control': 'private, no-store' };
const json = (body, status = 200) => Response.json(body, { status, headers });
const hex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
const digest = async secret => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret))));

export function januaryReadings(state, day = today()) {
  if (day < date) return [];
  const meters = new Map(state.meters.map(meter => [meter.id, meter]));
  const readings = new Map();
  for (const reading of state.readings) {
    if (reading.date !== date) continue;
    const meter = meters.get(reading.meterId);
    if (!properties.has(meter?.propertyId) || !types.has(meter.type)) continue;
    const key = `${meter.propertyId}:${meter.type}`;
    if (readings.has(key) && readings.get(key).value !== reading.value) throw Error('Ambiguous meter reading');
    readings.set(key, { property: meter.propertyId, type: meter.type, value: reading.value });
  }
  return [...readings.values()];
}

export function workbookRecords(state, day = today()) {
  const records = new Map();
  const meters = new Map(state.meters.map(meter => [meter.id, meter]));
  for (const reading of state.readings) {
    if (reading.date < syncStart + '-01' || reading.date > day || !reading.date.endsWith('-01')) continue;
    const meter = meters.get(reading.meterId);
    if (!properties.has(meter?.propertyId) || !types.has(meter.type)) continue;
    const period = reading.date.slice(0, 7);
    const key = `${period}:${meter.propertyId}:${meter.type}`;
    if (records.has(key) && records.get(key).value !== reading.value) throw Error('Ambiguous meter reading');
    records.set(key, { period, property: meter.propertyId, type: meter.type, value: reading.value });
  }
  const rents = new Map();
  for (const payment of state.payments) {
    const { period, propertyId: property } = payment;
    if (payment.kind !== 'rent' || !['p231', 'p741'].includes(property) ||
        period < syncStart || period > day.slice(0, 7) || payment.date > day) continue;
    const key = `${period}:${property}`;
    const previous = rents.get(key)?.kopecks || 0;
    rents.set(key, { period, property, kopecks: previous + Math.round(payment.amount * 100) });
  }
  return [...records.values(), ...Array.from(rents.values(), ({ period, property, kopecks }) => ({ period, property, type: 'rent', value: kopecks / 100000 }))];
}

export async function handleJanuaryExcel(request, db, readState) {
  if (!db) return json({ error: 'Хранилище недоступно.' }, 503);
  const url = new URL(request.url);
  const ongoing = url.pathname.startsWith('/api/excel-sync');
  const id = ongoing ? 2 : 1;
  const settings = url.pathname.endsWith('/key');
  if (settings) {
    if (!['POST', 'DELETE'].includes(request.method)) return json({}, 405);
    if (request.headers.get('Origin') !== url.origin) return json({}, 403);
    await db.prepare('CREATE TABLE IF NOT EXISTS excel_sync_key (id INTEGER PRIMARY KEY, digest TEXT NOT NULL)').run();
    if (request.method === 'DELETE') {
      await db.prepare('DELETE FROM excel_sync_key WHERE id = ?').bind(id).run();
      return json({ revoked: true });
    }
    const key = hex(crypto.getRandomValues(new Uint8Array(32)));
    await db.prepare('INSERT INTO excel_sync_key (id, digest) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET digest = excluded.digest').bind(id, await digest(key)).run();
    return json({ key });
  }
  if (request.method !== 'GET') return json({}, 405);
  const key = request.headers.get('Authorization')?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
  if (!key) return json({}, 403);
  try {
    const row = await db.prepare('SELECT 1 AS valid FROM excel_sync_key WHERE id = ? AND digest = ?').bind(id, await digest(key)).first();
    if (!row) return json({}, 403);
  } catch (error) {
    if (String(error.message).includes('no such table')) return json({}, 403);
    return json({}, 503);
  }
  try {
    const state = await readState();
    return json(ongoing ? { version: 1, records: workbookRecords(state) } : { date, readings: januaryReadings(state) });
  } catch { return json({ error: 'Данные для Excel требуют проверки.' }, 503); }
}
