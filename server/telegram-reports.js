import { addMonths, cents, finances, money, monthOf, MONTHS, occupiedRentPlan, rentPotential, rentVacancyLoss, today } from '../src/domain.js';

export function previousReportMonth(day) {
  return addMonths(monthOf(day), -1);
}

export function scheduledTelegramReports(day) {
  if (day.endsWith('-12-25')) return [day.slice(0, 4)];
  if (day.endsWith('-01')) return [previousReportMonth(day)];
  return [];
}

function annualOccupancyLines(state, year, day) {
  const scope = { year, now: day };
  const potential = rentPotential(state, scope);
  const plan = occupiedRentPlan(state, scope);
  const loss = rentVacancyLoss(state, scope);
  const elapsed = loss.months.filter(item => item.period <= monthOf(day));
  const elapsedLoss = elapsed.some(item => item.amount === null) ? null :
    elapsed.reduce((sum, item) => sum + cents(item.amount), 0) / 100;
  const amount = value => value === null ? 'недостаточно данных' : money(value);
  const monthName = period => MONTHS[Number(period.slice(-2)) - 1];
  const bases = [
    `Аренда при полной загрузке за год: ${amount(potential.rent)}`,
    `План аренды с учётом простоя за год: ${money(plan.rent)}`,
    `Упущенная выручка из-за простоя: ${amount(elapsedLoss)}`,
  ];
  const rows = plan.properties.flatMap(p => {
    const property = state.properties.find(item => item.id === p.propertyId);
    const full = potential.properties.find(item => item.propertyId === p.propertyId);
    const months = p.months.filter(m => m.period <= monthOf(day)).map(m => ({
      ...m, loss: elapsed.find(item => item.period === m.period).properties.find(item => item.propertyId === p.propertyId).amount,
    }));
    const occupied = months.filter(m => m.source !== 'vacant').length;
    const vacant = months.filter(m => m.source === 'vacant' && m.loss !== null);
    const unknown = months.filter(m => m.source === 'vacant' && m.loss === null).length;
    const losses = months.filter(m => m.loss > 0);
    const lost = months.some(m => m.loss === null) ? null :
      losses.reduce((sum, m) => sum + cents(m.loss), 0) / 100;
    const vacantNames = vacant.length ? ` (${vacant.map(m => monthName(m.period)).join(', ')})` : '';
    return [
      `• ${property.title}: при полной загрузке ${amount(full.rent)}.`,
      `  Сдавалась: ${occupied} мес. · Простой: ${vacant.length} мес.${vacantNames}${unknown ? ` · Нет данных: ${unknown} мес.` : ''}`,
      `  Упущено: ${amount(lost)}${losses.length ? ` (${losses.map(m => `${monthName(m.period)} — ${money(m.loss)}`).join('; ')})` : ''}.`,
    ];
  });
  return [...bases, ...rows, ''];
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
    ...(!month ? annualOccupancyLines(state, year, day) : []),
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
