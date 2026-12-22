"""Run only on a dedicated, authorized test account. Never prints credentials."""
import sys
import hashlib
import json
import os
import secrets
import sqlite3
import time
import threading
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import quote

import requests

session = requests.Session()
session.headers['Authorization'] = 'Bearer ' + os.environ['CLOUDFLARE_API_TOKEN']
base = 'https://api.cloudflare.com/client/v4'


def api(method, route, **kwargs):
    response = session.request(method, base + route, timeout=60, **kwargs)
    if not response.ok:
        print('API failure', method, route.split('/')[-1], response.status_code,
              [e.get('code') for e in response.json().get('errors', [])])
        raise RuntimeError('API failure')
    return response.json()['result']


accounts = api('GET', '/accounts')
assert len(accounts) == 1
a = '/accounts/' + accounts[0]['id']
subdomain = api('GET', a + '/workers/subdomain')['subdomain']
name = 'hitokoto-p2-' + secrets.token_hex(6)
print('Temporary resources:', name, flush=True)
worker = a + '/workers/scripts/' + name
bucket = a + '/r2/buckets/' + name
url = 'https://' + name + '.' + subdomain + '.workers.dev/'
auth = 'Bearer ' + secrets.token_hex(32)
start = int(time.time()*1000)
data = []
clients = threading.local()
local = Path('.data')
seed = local / 'seed'
code = Path('dist/bench.js').read_bytes()
profiling = '--profile' in sys.argv
if not profiling:
    head = sqlite3.connect(seed/'control.db').execute('select body from head').fetchone()[0]


def call(path, payload=None, key=None, report=True):
    before = time.monotonic()
    if not hasattr(clients, 'http'):
        clients.http = requests.Session()
        clients.http.mount('https://', HTTPAdapter(max_retries=Retry(total=3, backoff_factor=0.5, allowed_methods={'GET'})))
    r = (requests if payload is not None else clients.http).request('POST' if payload is not None else 'GET', url + path,
                         data=payload, params={'key': key} if key else None,
                         headers={'Authorization': auth}, timeout=40, allow_redirects=False)
    row = dict(path=path, status=r.status_code, ms=round((time.monotonic()-before)*1000, 2),
               reads=r.headers.get('X-Reads'), region=r.headers.get('cf-ray', '').split('-')[-1])
    if report:
        data.append(row)
        if not path.startswith(('cold', 'warm','stage-')) or not r.ok:
            print(path, r.status_code, row['region'], r.text[:110] if r.headers.get('Content-Type','').startswith('application/json') and not path.startswith(('cold','warm')) else '', flush=True)
    return r


def upload(item):
    op, path, value = item
    for _ in range(6):
        try:
            r = call(op, value, path, False)
            if r.ok:
                return
            print('upload retry', path, r.status_code)
        except requests.RequestException as err:
            print('upload retry',path,type(err).__name__)
        time.sleep(2)
    raise RuntimeError('failed upload: '+path)


def query():
    payload = {'queryId': 'hitokoto-p2', 'view': 'events',
               'timeframe': {'from': start-30000, 'to': int(time.time()*1000)},
               'limit': 2000, 'parameters': {'datasets': ['cloudflare-workers'],
               'filters': [{'key': '$workers.scriptName', 'operation': 'eq', 'type': 'string', 'value': name}]}}
    result = api('POST', a+'/workers/observability/telemetry/query', json=payload)
    events = result['events']
    if isinstance(events, dict):
        events = events.get('events', events.get('data', []))
    timings = []
    for event in events:
        source = event if '$workers' in event else event.get('source', event)
        w = source.get('$workers', {})
        if w.get('scriptName') != name:
            continue
        req = w.get('event', {}).get('request', {})
        path = req.get('url', '').split('.workers.dev/')[-1].split('?')[0]
        if path and path not in ('raw', 'seed') and 'cpuTimeMs' in w:
            timings.append(dict(path=path, cpu=w['cpuTimeMs'], wall=w.get('wallTimeMs'), outcome=w.get('outcome')))
    print('events', len(events), 'timings', len(timings), flush=True)
    if events and not timings:
        print('fields', list(events[0].keys()), list(events[0].get('source', {}).keys()))
    return timings


def profile():
    # Use only an account-owned, short-lived token scoped to the test account.
    # Never log the credentials or child process stderr.
    from subprocess import run as execute
    import re
    env = os.environ.copy()
    token = env.pop('CLOUDFLARE_API_TOKEN')
    env.update(R2_ACCOUNT_ID=accounts[0]['id'], R2_BUCKET=name, R2_PREFIX='v1/',
               R2_ACCESS_KEY_ID=api('GET', a + '/tokens/verify')['id'],
               R2_SECRET_ACCESS_KEY=hashlib.sha256(token.encode()).hexdigest())
    env.pop('R2_SESSION_TOKEN', None)
    def cli(command, *arg):
        result = execute(['node','--use-env-proxy','apps/server/sync-cli.ts',command,'--r2',*arg],
                         capture_output=True, env=env, timeout=600)
        if result.returncode:
            reason = re.search(rb'R2 (?:GET|PUT) [0-9]{3}|R2 transport failure|R2 retry limit: [0-9]+|immutable write conflict|R2 returned no strong ETag',result.stderr)
            raise RuntimeError(reason.group().decode() if reason else 'CLI failed: '+command)
        status=json.loads(result.stdout)
        print('CLI',command,status['version'],status['total'],status['revision'],flush=True)
        return status
    cli('init')
    status=cli('sync','.data/full')
    if status['total']!=11375:
        raise RuntimeError('unexpected benchmark input')
    result=call('check-s3').json()
    if result.get('version')!='1.0.1437' or result.get('part')!=2044:
        raise RuntimeError('binding could not verify the CLI snapshot')
    time.sleep(1.2)
    if call('cas').json()!='applied' or cli('status')['revision']!=str(int(status['revision'])+1):
        raise RuntimeError('CAS round trip failed')
    modes={'stage-ping':'','stage-get':'','stage-index':'','stage-row':'',
           'cold-gbk':'charset=gbk','cold-json':'max_length=1000',
           'cold-jsonp':'callback=cb&encode=text','warm-json':'c=k&min_length=1&max_length=25'}
    for mode,args in modes.items():
        def read(i):
            r=call(mode+'?n='+str(i)+'&'+args)
            if not r.ok:
                raise RuntimeError('failed '+mode)
        read(0)
        with ThreadPoolExecutor(3) as pool:
            list(pool.map(read,range(1,101)))
        print(mode,'done',flush=True)
    # Re-run the same first eight steps through the largest source category.
    keys=['version.json','categories.json']+['sentences/'+k+'.json' for k in 'abcd']
    with ThreadPoolExecutor(3) as pool:
        list(pool.map(upload,[('raw',key,(local/'full'/key).read_bytes()) for key in keys]))
    call('init?build=1').raise_for_status()
    for i in range(9):
        time.sleep(1.15)
        call('step-split-'+str(i)+'?build=1').raise_for_status()

def run():
    for _ in range(25):
        try:
            if call('info', report=False).ok:
                break
        except requests.RequestException:
            pass
        time.sleep(2)
    else:
        raise RuntimeError('route unavailable')
    if profiling:
        return profile()
    inputs = [('raw', f.relative_to(local/'full').as_posix(), f.read_bytes()) for f in (local/'full').rglob('*.json')]
    inputs += [('seed', 'v1/'+f.relative_to(seed).as_posix(), f.read_bytes()) for f in seed.rglob('*') if f.is_file() and f.suffix != '.db']
    with ThreadPoolExecutor(5) as pool:
        list(pool.map(upload, inputs))
    upload(('seed','v1/head',head))
    call('info')
    for i in range(15):
        time.sleep(1.15)
        if not call('step-inc-'+str(i)).ok:
            break
    call('info')
    call('init?build=1')
    for i in range(27):
        time.sleep(1.15)
        if not call('step-split-'+str(i)+'?build=1').ok:
            break
    call('info?build=1')
    for mode in ['cold-gbk','cold-json','cold-jsonp','warm-json']:
        def read(i):
            args = {'cold-gbk':'charset=gbk','cold-json':'max_length=1000',
                    'cold-jsonp':'callback=cb&encode=text','warm-json':'c=k&min_length=1&max_length=25'}
            return call(mode+'?'+args[mode]+'&n='+str(i)).status_code
        read(0)
        with ThreadPoolExecutor(3) as pool:
            list(pool.map(read, range(1,101)))
        print(mode, 'done', flush=True)
    time.sleep(1.2)
    with ThreadPoolExecutor(2) as pool:
        list(pool.map(call, ['cas','cas']))
    time.sleep(1.2)
    call('rollback')
    call('info')


api('POST', a+'/r2/buckets', json={'name': name})
deployed = False
try:
    meta = {'main_module':'index.js','compatibility_date':'2026-09-01',
            'observability':{'enabled':True,'head_sampling_rate':1},
            'bindings':[{'type':'r2_bucket','name':'BUCKET','bucket_name':name},
                        {'type':'plain_text','name':'AUTH_HASH','text':hashlib.sha256(auth.encode()).hexdigest()}]}
    result = api('PUT', worker, files={'metadata': (None,json.dumps(meta),'application/json'),
                                       'index.js': ('index.js',code,'application/javascript+module')})
    deployed = True
    print('startup', result.get('startup_time_ms'), 'usage', result.get('usage_model'), flush=True)
    api('POST',worker+'/subdomain', json={'enabled':True,'previews_enabled':False})
    run()
    for attempt in range(4):
        time.sleep(20)
        timings = query()
        (local/('hosted-'+name+'.json')).write_text(json.dumps({'name':name,'startup':result.get('startup_time_ms'),'usage':result.get('usage_model'),'requests':data,'timings':timings}))
        if len(timings)>=len(data)+1:
            break
finally:
    def remove(route):
        for attempt in range(4):
            try:
                r=session.delete(base+route,timeout=30)
                if r.ok or r.status_code==404:
                    return
            except requests.RequestException:
                pass
            time.sleep(2**attempt)
        raise RuntimeError('cleanup failed for '+name)
    def delete(item):
        remove(bucket+'/objects/'+quote(item['key'],safe='/'))
    try:
        if deployed:
            remove(worker)
    finally:
        for _ in range(10):
            keys = api('GET', bucket+'/objects?per_page=1000')
            if not keys:
                break
            with ThreadPoolExecutor(5) as pool:
                list(pool.map(delete,keys))
        remove(bucket)
    scripts=api('GET', a+'/workers/scripts')
    buckets=api('GET', a+'/r2/buckets?per_page=1000')['buckets']
    if any(x['id']==name for x in scripts) or any(x['name']==name for x in buckets):
        raise RuntimeError('cleanup incomplete: '+name)
    (local/('requests-'+name+'.json')).write_text(json.dumps(data))
    print('removed temporary resources', flush=True)
