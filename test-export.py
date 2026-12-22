"""Check a real export against its preserved server rows: python3 test-export.py DIRECTORY."""
import collections
import csv
import json
from pathlib import Path
import sys

directory = Path(sys.argv[1])
data = json.loads((directory / 'prompts.json').read_text())
nodes = {n['id']: n for n in data['rawNodes']}
assert len(nodes) == len(data['rawNodes']) == data['allNodes']
assert data['complete'] and data['pages'] > 0
media = {key: n for key, n in nodes.items() if n['type'] in ('image', 'video')}
rows = {r['node_id']: r for r in data['rows']}
assert len(rows) == len(data['rows']) and rows.keys() == media.keys()
for key, row in rows.items():
    expected = media[key]['data'].get('prompt')
    expected = expected if isinstance(expected, str) else None
    assert row['prompt'] == expected, key
    assert row['prompt_status'] == ('missing' if expected is None else 'present' if expected.strip() else 'empty')
    assert row['prompt_characters'] == (len(expected.encode('utf-16-le')) // 2 if expected else 0)
    for field in row['prompt_fields']:
        value = media[key]
        for part in field['path'].split('.'):
            value = value[int(part)] if isinstance(value, list) else value[part]
        assert field['value'] == value
for kind in ('image', 'video'):
    selected = [r for r in rows.values() if r['type'] == kind]
    counts = collections.Counter(r['prompt_status'] for r in selected)
    assert data[kind] == {'nodes': len(selected), **{k: counts[k] for k in ('present', 'empty', 'missing')}}
with (directory / 'prompts.csv').open(encoding='utf-8-sig', newline='') as file:
    records = list(csv.DictReader(file))
assert len(records) == len(rows)
for record in records:
    expected = rows[record['node_id']]['prompt'] or ''
    if expected.lstrip().startswith(('=', '+', '-', '@', '\t', '\r')):
        expected = "'" + expected
    assert record['prompt'] == expected
print(f"PASS: {len(nodes)} server nodes, {len(rows)} media rows; full prompts, counts, nested prompt fields and CSV match")
