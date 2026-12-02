"""Regenerate the existing UI allowlist hashes from local source bytes, offline.
The inherited refresh-integrity.py is absent from this snapshot. No engine or
release/package pins are changed by this narrowly scoped generator.
"""
import hashlib
import json
from pathlib import Path
root = Path(__file__).resolve().parent
path = root / 'ui-manifest.json'
manifest = json.loads(path.read_text())
for name in manifest['files']:
    source = (root / 'ui' / name).resolve()
    if not source.is_relative_to(root / 'ui') or not source.is_file():
        raise ValueError('UI_ALLOWLIST_SOURCE_INVALID')
    manifest['files'][name] = hashlib.sha256(source.read_bytes()).hexdigest()
path.write_text(json.dumps(manifest, indent=2) + '\n')
print('PASS regenerated UI integrity hashes for', len(manifest['files']), 'allowlisted assets')
