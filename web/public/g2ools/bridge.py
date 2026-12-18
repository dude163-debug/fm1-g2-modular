import sys, json, tempfile
from pathlib import Path
sys.path.insert(0, '/g2ools')
from pch2_to_modular1 import convert

def convert_bytes(data, name):
    path = Path('/tmp') / (name or 'patch.pch2')
    path.write_bytes(bytes(data))
    return json.dumps(convert(path))

def convert_file(path, name):
    result = convert(Path(path))
    # The parser reads from /tmp/input.pch2 in the browser. Restore the
    # original upload name so downloaded JSON keeps the source patch name.
    if name:
        result['name'] = Path(name).stem
    return json.dumps(result)
