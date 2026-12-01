import { charges, monthOf, RESOURCES, today } from './domain.js';

export function reminders(state, now = today()) {
  const period = monthOf(now);
  const readingDate = period + '-01';
  const recorded = new Set(state.readings.filter(r => r.date === readingDate).map(r => r.meterId));
  const readings = state.properties.flatMap(property => {
    const missing = state.meters.filter(m => m.propertyId === property.id && !m.retired && !recorded.has(m.id));
    return missing.length ? [{
      type: 'readings', date: readingDate, propertyId: property.id, title: property.title,
      detail: missing.map(m => RESOURCES[m.type].label).join(', '),
    }] : [];
  });
  const rent = charges(state, period, now)
    .filter(c => c.period === period && c.due && c.due <= now && c.debt > 0)
    .map(c => ({
      type: 'payment', date: c.due, period, propertyId: c.propertyId, contractId: c.contractId,
      title: state.properties.find(p => p.id === c.propertyId)?.title || 'Квартира',
      amount: c.debt,
    }));
  return [...readings, ...rent];
}
