import { addMonths, finances, money, monthOf, MONTHS, today } from '../src/domain.js';

export function previousReportMonth(day) {
  return addMonths(monthOf(day), -1);
}

export function scheduledTelegramReports(day) {
  if (!day.endsWith('-01')) return [];
  const month = previousReportMonth(day);
  return day.endsWith('-01-01') ? [month, month.slice(0, 4)] : [month];
}

export function telegramReport(state, period, day = today()) {
  if (!/^20\d{2}(?:-(?:0[1-9]|1[0-2]))?$/.test(period)) {
    throw Error('Укажите месяц в формате ГГГГ-ММ или год в формате ГГГГ.');
  }
  const [year, month] = period.split('-');
  if (period > (month ? monthOf(day) : day.slice(0, 4))) throw Error('Отчёт за будущий период пока недоступен.');
  const filter = { year, month: month || 'all', now: day };
  const total = finances(state, filter);
  const incomplete = period === (month ? monthOf(day) : day.slice(0, 4));
  const heading = month ? `Отчёт за месяц · ${MONTHS[Number(month)-1]} ${year}` : `Отчёт за год · ${year}`;
  const rentals = state.properties.filter(p => p.use === 'rental').map(p => {
    const item = finances(state, { ...filter, propertyId: p.id });
    return `• ${p.title}: аренда ${money(item.rent)}, расходы ${money(item.expenses)}, прибыль ${money(item.profit)}`;
  });
  return [
    'Rental Apart KW',
    heading + (incomplete ? ` (по ${day.split('-').reverse().join('.')})` : ''),
    '',
    `Получено аренды: ${money(total.rent)}`,
    ...(total.reimbursements ? [`Возмещения расходов: ${money(total.reimbursements)}`] : []),
    `Оплачено расходов по аренде: ${money(total.expenses)}`,
    `Прибыль от аренды: ${money(total.profit)}`,
    ...rentals,
    ...(total.rentAdjustment ? [`Корректировка годового итога: ${money(total.rentAdjustment)}. Учитывается только в общем итоге.`] : []),
    '',
    `Расходы на своё жильё: ${money(total.homeExpenses)}`,
    `Остаток с учётом жилья: ${money(total.remaining)}`,
  ].join('\n');
}
