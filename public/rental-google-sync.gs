const RENTAL_WORKBOOK_ID = '1EAHe36w_Db3mHEzjEfxbGBs5EvO7xUjlIVD7WrKLyeI';
const RENTAL_APARTMENTS = { p231: 231, p741: 741, p17: 17 };
const RENTAL_COLUMNS = { water: 0, gas: 1, power: 2, rent: 3 };
const RENTAL_MONTHS = 'Январь Февраль Март Апрель Май Июнь Июль Август Сентябрь Октябрь Ноябрь Декабрь'.split(' ');
const RENTAL_YELLOW = '#ffff00';

function doPost(event) {
  const result = value => ContentService.createTextOutput(JSON.stringify(value)).setMimeType(ContentService.MimeType.JSON);
  let lock;
  try {
    if (!event || !event.postData || event.postData.contents.length > 500000) return result({ ok: false });
    const request = JSON.parse(event.postData.contents);
    const properties = PropertiesService.getScriptProperties();
    if (!rentalEqualKey(request.key, properties.getProperty('RENTAL_SYNC_KEY')) || request.spreadsheetId !== RENTAL_WORKBOOK_ID) return result({ ok: false });
    const workbook = SpreadsheetApp.openById(RENTAL_WORKBOOK_ID);
    const success = { ok: true, spreadsheetId: RENTAL_WORKBOOK_ID };
    if (request.operation === 'ping') return result({ ...success, ready: !!workbook.getSheetByName('2027') });
    if (request.operation !== 'sync' || !Number.isSafeInteger(request.revision) || request.revision < 0 ||
        !Array.isArray(request.records) || !request.records.every(rentalValidRecord)) return result({ ok: false });

    lock = LockService.getScriptLock();
    if (!lock.tryLock(8000)) return result({ ok: false });
    const revision = Number(properties.getProperty('lastRevision') || '-1');
    if (request.revision < revision) return result({ ...success, stale: true });
    properties.setProperty('lastRevision', String(request.revision));

    const conflicts = [];
    const worksheets = new Map();
    const pending = new Map();
    const visited = new Set();
    let matched = 0;
    for (const record of request.records) {
      const year = record.period.slice(0, 4);
      if (!worksheets.has(year)) {
        const sheet = workbook.getSheetByName(year);
        const grid = sheet?.getRange(1, 1, Math.min(sheet.getMaxRows(), 150), Math.min(sheet.getMaxColumns(), 50)).getValues();
        worksheets.set(year, sheet ? { sheet, layout: rentalLayout(grid), grid } : null);
      }
      const destination = worksheets.get(year);
      const block = destination?.layout.get(record.property);
      if (!block || (record.type === 'rent' && !block.rent)) {
        conflicts.push(`${record.period}/${record.property}/${record.type}`);
        continue;
      }
      const row = block.row + Number(record.period.slice(5, 7));
      const column = block.column + RENTAL_COLUMNS[record.type];
      const target = destination.sheet.getRange(row, column);
      const label = `${year}!${target.getA1Notation()}`;
      if (visited.has(label)) return result({ ok: false });
      visited.add(label);
      const current = destination.grid[row - 1][column - 1];
      if (current === record.value) { matched++; continue; }
      const key = `value:${label}`;
      const prior = properties.getProperty(key);
      const owned = prior !== null && current === Number(prior) && target.getBackground().toLowerCase() === RENTAL_YELLOW;
      if (target.getFormula() || (current !== '' && !owned)) {
        conflicts.push(label);
        continue;
      }
      pending.set(key, { target, record, current, label });
    }

    const written = {};
    for (const [key, item] of pending) {
      if (item.target.getFormula() || item.target.getValue() !== item.current) { conflicts.push(item.label); continue; }
      item.target.setValue(item.record.value).setBackground(RENTAL_YELLOW);
      written[key] = String(item.record.value);
    }
    SpreadsheetApp.flush();
    for (const [key, item] of pending) {
      if (Object.prototype.hasOwnProperty.call(written, key) && (item.target.getValue() !== item.record.value || item.target.getBackground().toLowerCase() !== RENTAL_YELLOW)) {
        conflicts.push(item.label);
        delete written[key];
      }
    }
    if (Object.keys(written).length) properties.setProperties(written);
    return result({ ...success, written: Object.keys(written).length, matched, conflicts });
  } catch {
    return result({ ok: false });
  } finally {
    if (lock?.hasLock()) lock.releaseLock();
  }
}

function rentalEqualKey(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || !/^[a-f0-9]{64}$/.test(left) || right.length !== 64) return false;
  let diff = 0;
  for (let i = 0; i < 64; i++) diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return diff === 0;
}

function rentalValidRecord(record) {
  return record && /^20\d{2}-(0[1-9]|1[0-2])$/.test(record.period) && Object.prototype.hasOwnProperty.call(RENTAL_APARTMENTS, record.property) &&
    Object.prototype.hasOwnProperty.call(RENTAL_COLUMNS, record.type) && !(record.property === 'p17' && record.type === 'rent') &&
    Number.isFinite(record.value) && record.value >= 0 && record.value <= 1e10;
}

function rentalLayout(grid) {
  const layout = new Map();
  for (let row = 0; row + 12 < grid.length; row++) {
    for (let column = 0; column + 4 < grid[row].length; column++) {
      if (String(grid[row][column]).trim() !== 'Месяц' || grid[row][column + 1] !== 'Хол.вода' ||
          grid[row][column + 2] !== 'Газ' || grid[row][column + 3] !== 'Электричество' ||
          !RENTAL_MONTHS.every((month, i) => grid[row + i + 1][column] === month)) continue;
      const headers = grid.slice(Math.max(0, row - 9), row);
      for (const [property, number] of Object.entries(RENTAL_APARTMENTS)) {
        if (!headers.some(header => header[column + 1] === number)) continue;
        if (layout.has(property)) throw Error('Duplicate apartment block');
        const rent = headers.some(header => /^(забрал|аренда|на сбере)/i.test(String(header[column + 4]).trim()));
        layout.set(property, { row: row + 1, column: column + 2, rent });
      }
    }
  }
  return layout;
}
