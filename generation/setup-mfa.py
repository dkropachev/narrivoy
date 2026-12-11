"""Download matching, pinned models directly from MFA upstream GitHub releases."""
from pathlib import Path
import hashlib
import json
import urllib.request

models = [('acoustic','english_us_arpa','3.0.0','zip'),('dictionary','english_us_arpa','3.0.0','dict'),
          ('acoustic','russian_mfa','3.1.0','zip'),('dictionary','russian_mfa','3.1.0','dict'),
          ('acoustic','spanish_mfa','3.3.0','zip'),('dictionary','spanish_spain_mfa','3.3.0','dict')]
models.append(('g2p','russian_mfa','3.1.0','zip'))
root=Path('.runtime/models');root.mkdir(parents=True,exist_ok=True)
provenance=[]
for kind,name,version,extension in models:
    url=f'https://github.com/MontrealCorpusTools/mfa-models/releases/download/{kind}-{name}-v{version}/{name}.{extension}'
    dest=root/(f'{name}_g2p.zip' if kind=='g2p' else f'{name}.{extension}')
    if not dest.exists():
        tmp=dest.with_suffix('.partial');urllib.request.urlretrieve(url,tmp);tmp.replace(dest)
    provenance.append(dict(kind=kind,name=name,version=version,url=url,sha256=hashlib.sha256(dest.read_bytes()).hexdigest()))
(root/'provenance.json').write_text(json.dumps(provenance,indent=2)+'\n')
print('Upstream models ready in',root)
