"""Make a verified, narrow patch to the owner's existing XLSX.

Usage: python excel-mirror.py current.xlsx portfolio.json result.xlsx YYYY-MM-DD
The input snapshot is the private Site's GET /api/portfolio response.
"""
from copy import copy
import json
import re
import sys
from collections import defaultdict
from decimal import Decimal
from pathlib import Path
from xml.etree import ElementTree as ET
from zipfile import ZipFile

from openpyxl import load_workbook

MONTHS = 'Январь Февраль Март Апрель Май Июнь Июль Август Сентябрь Октябрь Ноябрь Декабрь'.split()
RESOURCE_HEADERS = ('Хол.вода', 'Газ', 'Электричество')
TYPES = ('water', 'gas', 'power')
PROPERTY_NUMBERS = {'p231': 231, 'p741': 741, 'p17': 17}
START = '2026-12'
YELLOW = 'FFFFFF00'
MAIN = '{http://schemas.openxmlformats.org/spreadsheetml/2006/main}'
REL = '{http://schemas.openxmlformats.org/officeDocument/2006/relationships}'


def records(snapshot, day):
    readings = defaultdict(list)
    meters = {item['id']: item for item in snapshot['meters']}
    for reading in snapshot['readings']:
        date = reading['date']
        if not (START + '-01' <= date <= day and date.endswith('-01')):
            continue
        meter = meters[reading['meterId']]
        readings[(date[:7], meter['propertyId'], meter['type'])].append(reading['value'])

    rent = defaultdict(lambda: Decimal(0))
    for payment in snapshot['payments']:
        period, prop = payment['period'], payment['propertyId']
        # November on the Crimean apartment was explicitly authorized earlier.
        if payment['kind'] == 'rent' and payment['date'] <= day and (
            period >= START or (period, prop) == ('2026-11', 'p741')
        ):
            rubles = Decimal(str(payment['amount'])).quantize(Decimal('.01'))
            rent[(period, prop, 'rent')] += rubles / 1000
    values = dict(rent)
    for key, entries in readings.items():
        if len(set(entries)) != 1:
            raise ValueError(f'Ambiguous reading for {key}.')
        values[key] = Decimal(str(entries[0]))
    return values


def layout(sheet):
    """Use all 12 month labels, meter labels and the apartment number to find the input blocks."""
    blocks = {}
    for row in sheet.iter_rows(max_row=min(sheet.max_row, 150), max_col=min(sheet.max_column, 50)):
        for cell in row:
            if str(cell.value).strip() != 'Месяц':
                continue
            r, c = cell.row, cell.column
            if tuple(sheet.cell(r, c+i).value for i in range(1, 4)) != RESOURCE_HEADERS:
                continue
            if [sheet.cell(r+i, c).value for i in range(1, 13)] != MONTHS:
                continue
            labels = [sheet.cell(i, c+1).value for i in range(max(1, r-9), r)]
            for prop, number in PROPERTY_NUMBERS.items():
                if number in labels:
                    if prop in blocks:
                        raise ValueError(f'Duplicate input block in {sheet.title}: {prop}.')
                    blocks[prop] = (r, c)
    return blocks


def locate(book, layouts, period, prop, kind):
    year, month = period.split('-')
    sheet_name = year
    if prop not in PROPERTY_NUMBERS or (kind == 'rent' and prop == 'p17'):
        return None
    if year not in book and month == '01' and kind in TYPES:
        previous = str(int(year)-1)
        if previous in book:
            if previous not in layouts:
                layouts[previous] = layout(book[previous])
            block = layouts[previous].get(prop)
            if block:
                row, col = block
                if book[previous].cell(row+13, col).value == f'Январь {year[2:]}':
                    return book[previous].cell(row+13, col+1+TYPES.index(kind))
    if sheet_name not in book:
        return None
    if sheet_name not in layouts:
        layouts[sheet_name] = layout(book[sheet_name])
    block = layouts[sheet_name].get(prop)
    if not block:
        return None
    row, col = block
    if kind == 'rent':
        labels = [str(book[sheet_name].cell(i, col+4).value).strip().lower() for i in range(max(1, row-9), row+1)]
        if not any(label.startswith(('забрал', 'аренда', 'на сбере')) for label in labels):
            raise ValueError(f'No confirmed rent column in {sheet_name}: {prop}.')
    return book[sheet_name].cell(row + int(month), col + (4 if kind == 'rent' else 1+TYPES.index(kind)))


def append_xml(xml, section, child):
    pattern = re.compile(r'(<'+section+r'\b[^>]*?\bcount=")(\d+)("[^>]*>)(.*?)(</'+section+r'>)', re.S)
    updated, count = pattern.subn(lambda m: m[1]+str(int(m[2])+1)+m[3]+m[4]+child+m[5], xml, count=1)
    if count != 1:
        raise ValueError(f'Cannot extend {section}.')
    return updated


def yellow_style_factory(styles):
    document = ET.fromstring(styles)
    fills = document.find(MAIN+'fills')
    xfs = document.find(MAIN+'cellXfs')
    fill = next((i for i, node in enumerate(fills)
                 if (fg := node.find(MAIN+'patternFill/'+MAIN+'fgColor')) is not None
                 and fg.get('rgb') == YELLOW and node[0].get('patternType') == 'solid'), None)
    if fill is None:
        fill = len(fills)
        styles = append_xml(styles, 'fills', f'<fill><patternFill patternType="solid"><fgColor rgb="{YELLOW}"/><bgColor rgb="{YELLOW}"/></patternFill></fill>')
    originals = re.search(r'<cellXfs\b[^>]*>(.*?)</cellXfs>', styles, re.S)[1]
    xfs_xml = re.findall(r'<xf\b[^>]*?(?:/>|>.*?</xf>)', originals, re.S)
    if len(xfs_xml) != len(xfs):
        raise ValueError('Cannot identify cell styles.')
    mapped = {}
    def style_for(old):
        nonlocal styles
        if old not in mapped:
            if old >= len(xfs_xml):
                raise ValueError('Unknown cell style.')
            xml, count = re.subn(r'\bfillId="\d+"', f'fillId="{fill}"', xfs_xml[old], count=1)
            if count != 1:
                raise ValueError('Cannot assign yellow fill.')
            xml, count = re.subn(r'\bapplyFill="[^"]*"', 'applyFill="1"', xml, count=1)
            if not count:
                xml = xml.replace('<xf ', '<xf applyFill="1" ', 1)
            existing = next((i for i, item in enumerate(xfs_xml) if item == xml), None)
            mapped[old] = existing if existing is not None else len(xfs_xml) + sum(i >= len(xfs_xml) for i in mapped.values())
            if existing is None:
                styles = append_xml(styles, 'cellXfs', xml)
        return mapped[old]
    return style_for, lambda: styles


def patch_cell(xml, address, value, style):
    pattern = re.compile(r'<c\b(?P<attrs>[^>]*?\br="'+address+r'"[^>]*?)(?:/>|>(?P<body>.*?)</c>)', re.S)
    def replace(match):
        attrs = match['attrs']
        body = match['body'] or ''
        if re.search(r'<f\b', body) or re.search(r'\bt="(?!n")', attrs):
            raise ValueError(f'{address} is not a numeric input cell.')
        if body and not re.fullmatch(r'<v>[^<]*</v>', body):
            raise ValueError(f'{address} has unexpected content.')
        if style is not None:
            attrs, replaced = re.subn(r'\bs="\d+"', f's="{style}"', attrs, count=1)
            if not replaced:
                attrs += f' s="{style}"'
        return f'<c{attrs}><v>{value:f}</v></c>'
    xml, count = pattern.subn(replace, xml, count=1)
    if count != 1:
        raise ValueError(f'The template has no existing input cell at {address}.')
    return xml


def worksheet_parts(archive):
    workbook = ET.fromstring(archive.read('xl/workbook.xml'))
    links = {r.get('Id'): r.get('Target') for r in ET.fromstring(archive.read('xl/_rels/workbook.xml.rels'))}
    return {s.get('name'): (target.lstrip('/') if target.startswith('/') else 'xl/'+target)
            for s in workbook.find(MAIN+'sheets') if (target := links.get(s.get(REL+'id')))}


def mirror(source, snapshot, output, day):
    book = load_workbook(source)
    changes, missing = defaultdict(dict), set()
    layouts = {}
    for (period, prop, kind), value in sorted(records(snapshot, day).items()):
        cell = locate(book, layouts, period, prop, kind)
        if cell is None:
            missing.add((period, prop, kind))
            continue
        if cell.data_type not in ('n',) or (cell.value is not None and not isinstance(cell.value, (int, float))):
            raise ValueError(f'Expected an input cell at {cell.parent.title}!{cell.coordinate}.')
        yellow = kind == 'rent'
        same = cell.value is not None and Decimal(str(cell.value)) == value
        marked = cell.fill.patternType == 'solid' and cell.fill.fgColor.rgb == YELLOW
        if not same or (yellow and not marked):
            changes[cell.parent.title][cell.coordinate] = (value, yellow, cell.style_id)

    if not changes:
        return {'changed': {}, 'missing': sorted(missing), 'verified': True}
    with ZipFile(source) as archive:
        parts = worksheet_parts(archive)
        original_styles = archive.read('xl/styles.xml').decode()
        make_yellow, updated_styles = yellow_style_factory(original_styles)
        changed = {}
        for sheet, cells in changes.items():
            path = parts[sheet]
            xml = archive.read(path).decode()
            for address, (value, yellow, style) in cells.items():
                xml = patch_cell(xml, address, value, make_yellow(style) if yellow else None)
            changed[path] = xml.encode()
        if updated_styles() != original_styles:
            changed['xl/styles.xml'] = updated_styles().encode()
        # Preserve formulas and have Excel recompute their cached results on load.
        workbook_xml = archive.read('xl/workbook.xml').decode()
        def request_recalculation(match):
            attrs = re.sub(r'\s(?:calcMode|fullCalcOnLoad|forceFullCalc)="[^"]*"', '', match[1]).rstrip(' /')
            return f'<calcPr{attrs} calcMode="auto" fullCalcOnLoad="1" forceFullCalc="1"/>'
        workbook_xml, count = re.subn(r'<calcPr\b([^>]*)/>', request_recalculation, workbook_xml, count=1)
        if count:
            changed['xl/workbook.xml'] = workbook_xml.encode()
        with ZipFile(output, 'w') as patched:
            for info in archive.infolist():
                patched.writestr(copy(info), changed.get(info.filename, archive.read(info.filename)))
        with ZipFile(output) as patched:
            if patched.testzip() is not None or any(patched.read(p) != archive.read(p) for p in archive.namelist() if p not in changed):
                raise ValueError('Unexpected XLSX archive changes.')

    updated = load_workbook(output)
    for sheet in book:
        for row in sheet.iter_rows():
            for old in row:
                new = updated[sheet.title][old.coordinate]
                change = changes.get(sheet.title, {}).get(old.coordinate)
                if change:
                    value, yellow, _ = change
                    if Decimal(str(new.value)) != value or (yellow and new.fill.fgColor.rgb != YELLOW):
                        raise ValueError(f'Verification failed at {sheet.title}!{old.coordinate}.')
                elif new.value != old.value or new._style != old._style:
                    raise ValueError(f'Unexpected change at {sheet.title}!{old.coordinate}.')
    return {'changed': {tab: sorted(cells) for tab, cells in changes.items()}, 'missing': sorted(missing), 'verified': True}


if __name__ == '__main__':
    source, snapshot_file, output, day = sys.argv[1:]
    snapshot = json.loads(Path(snapshot_file).read_text())
    print(json.dumps(mirror(source, snapshot['state'], output, day), ensure_ascii=False))
