"""Create a credential-free CSV and nearest-rank CPU and wall summaries."""
import collections
import csv
import json
import math
from pathlib import Path
import re
import sys

data = json.loads(Path(sys.argv[1]).read_text())
by_path = collections.defaultdict(list)
for r in data['timings']:
    if re.fullmatch(r'(?:stage-(?:ping|get|index|row)|cold-(?:gbk|json|jsonp)|warm-json|step-(?:inc|split)-[0-9]+|cas|rollback)',r['path']):
        assert isinstance(r['cpu'],(float,int)) and isinstance(r['wall'],(float,int))
        assert r['outcome'] == 'ok'
        by_path[r['path']].append((r['cpu'],r['wall']))

with Path(sys.argv[2]).open('w',newline='') as out:
    writer = csv.writer(out,lineterminator='\n')
    writer.writerow(['operation','cpu_ms','wall_ms'])
    for key,rows in sorted(by_path.items()):
        writer.writerows([[key,*row] for row in rows])

def stats(seq):
    return [sorted(seq)[math.ceil(len(seq)*p)-1] for p in (.5,.95,.99,1)]

for mode in ('stage-ping','stage-get','stage-index','stage-row','cold-gbk','cold-json','cold-jsonp','warm-json','step-inc','step-split','cas','rollback'):
    samples = [x for k,v in by_path.items() if k==mode or k.startswith(mode+'-') for x in v]
    req = [r for r in data['requests'] if r['path'].split('?')[0]==mode or r['path'].startswith(mode+'-')]
    if samples:
        cpu,wall = zip(*samples)
        print(mode,len(samples),stats(cpu),stats(wall),sum(x>10 for x in cpu),
              'read counts',collections.Counter(x['reads'] for x in req))
print('statuses',collections.Counter((x['status'],x['region']) for x in data['requests']))
