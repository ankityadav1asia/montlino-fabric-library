#!/usr/bin/env python3
"""Makes montlino-stock-sheet.xlsx with the dummy stock from site/orders/data/demo.json.
Import it in Google Sheets (File > Import > Upload), then paste Code.gs into Extensions > Apps Script."""
import json, pathlib
from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill, Alignment
from openpyxl.formatting.rule import FormulaRule

HERE = pathlib.Path(__file__).resolve().parent
SITE = HERE.parents[1] / 'site'
demo = json.loads((SITE / 'orders/data/demo.json').read_text(encoding='utf-8'))
fabrics = json.loads((SITE / 'data/fabrics.json').read_text(encoding='utf-8'))['fabrics']

wb = Workbook()
def tab(name, head, widths, first=False):
    ws = wb.active if first else wb.create_sheet()
    ws.title = name
    ws.append(head)
    for c, w in zip(ws[1], widths):
        c.font = Font(bold=True, color='FFFFFF'); c.fill = PatternFill('solid', fgColor='1F2A44'); c.alignment = Alignment(vertical='center')
        ws.column_dimensions[c.column_letter].width = w
    ws.freeze_panes = 'A2'
    return ws

s = tab('Stock', ['Code', 'Fabric', 'Stock (m)', 'Reserved (m)', 'Free (m)', 'Rate (Rs/m)'], [11, 34, 12, 14, 11, 13], True)
for i, f in enumerate(fabrics, 2):
    stock, rate = demo['stock'][f['code']]
    s.append([f['code'], f['name'], stock, f'=SUMIF(Holds!B:B,A{i},Holds!C:C)', f'=C{i}-D{i}', rate])
    for c in 'CF': s[f'{c}{i}'].fill = PatternFill('solid', fgColor='FFF7DC')          # the two columns people fill in
    for c in 'CDEF': s[f'{c}{i}'].number_format = '#,##0.##'
s.conditional_formatting.add(f'E2:E{len(fabrics) + 1}', FormulaRule(formula=['E2<5'], font=Font(bold=True, color='A5342E')))
holds = tab('Holds', ['Order', 'Code', 'Metres', 'Since'], [13, 11, 10, 20])
orders = tab('Orders', ['Order', 'PI No.', 'Customer', 'Fabrics', 'Total (Rs)', 'Status', 'Payment ref.', 'Payment', 'Cutting', 'Invoice No.', 'Updated'], [12, 16, 26, 38, 12, 22, 18, 12, 11, 17, 18])
# Three examples, so that the tabs are not empty. Their numbers start with DEMO, so they never collide with real orders.
def example(no, customer, items, status, ref='', payment='', cutting='', invoice='', at='2026-12-27 10:30'):
    total = round(sum(q * demo['stock'][c][1] for c, q in items) * (1 + demo['company']['gst_percent'] / 100) + 1e-6)
    orders.append([f'DEMO-{no}', f'PI/DEMO/{no:04d}' if ref else '', demo['customers'][customer]['name'], ', '.join(f'{c} {q}m' for c, q in items), total, status, ref, payment, cutting, invoice, at])
example(1, 0, [('WLS-12', 5), ('WLS-03', 3.5)], 'Invoiced', '426700000001', 'Verified', 'Cut', 'MTL/DEMO/0001', '2026-12-26 17:45')
example(2, 1, [('WLS-17', 7)], 'Accounts to verify', '426700000002', 'To verify', 'Notified')
example(3, 2, [('WLS-15', 8)], 'Not enough stock')
holds.append(['DEMO-2', 'WLS-17', 7, '2026-12-27 10:05'])
for r in orders.iter_rows(min_row=2, min_col=5, max_col=5): r[0].number_format = '#,##0'

c = tab('Customers', ['ID', 'Name', 'City', 'Address', 'State', 'State code', 'GSTIN'], [6, 28, 12, 34, 16, 11, 20])
for x in demo['customers']: c.append([x[k] for k in ('id', 'name', 'city', 'address', 'state', 'state_code', 'gstin')])
n = tab('Read me', ['DUMMY DATA FOR TESTING'], [90])
for t in ['Every customer, GSTIN, rate and stock figure in this file is invented.',
          'People fill in the yellow columns: Stock (m) and Rate (Rs/m). Reserved and Free are calculated.',
          'Holds and Orders are written by the order desk. Please do not edit them by hand.',
          'Rows that start with DEMO are examples. Delete them in Holds and Orders before real use.',
          'Customers is a reference copy. The server reads customers from orders/config.json.']: n.append([t])
wb.save(HERE / 'montlino-stock-sheet.xlsx')
print('montlino-stock-sheet.xlsx written,', len(fabrics), 'fabrics')
