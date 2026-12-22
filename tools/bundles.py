"""Download only fixed, checksum-pinned benchmark data, never committed."""
from base64 import b64encode
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from pathlib import Path
import json
import requests

for folder, version, pinned in [
    ('prev', '1.0.1436', '4c0df456f8f1d7141f219ba67b443deb8ebfb428544692abdda804f815f60de1'),
    ('full', '1.0.1437', '97997ef7536302f674e737c13918d920530a4ced5cbe2e00ee0d15c1d925af65'),
]:
    root = Path('.data') / folder
    (root/'sentences').mkdir(exist_ok=True, parents=True)
    def download(file, verify):
        for base in [f'https://cdn.jsdelivr.net/gh/hitokoto-osc/sentences-bundle@v{version}/',
                     f'https://raw.githubusercontent.com/hitokoto-osc/sentences-bundle/v{version}/']:
            try:
                data = requests.get(base+file, timeout=30).content
                if verify(data):
                    (root/file).write_bytes(data)
                    return data
            except requests.RequestException:
                continue
        raise RuntimeError(file)
    m = json.loads(download('version.json', lambda b: sha256(b).hexdigest()==pinned))
    def part(r):
        return download(r['path'][2:], lambda b: len(b)==r['size'] and b64encode(sha256(b).digest()).decode()==r['sha256'])
    with ThreadPoolExecutor(5) as pool:
        list(pool.map(part, [m['categories'],*m['sentences']]))
    print(folder, version)
