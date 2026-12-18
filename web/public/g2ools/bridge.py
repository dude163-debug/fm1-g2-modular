import sys, json, tempfile
from pathlib import Path
sys.path.insert(0, '/g2ools')
from pch2_to_modular1 import convert

def convert_bytes(data, name):
    path = Path('/tmp') / (name or 'patch.pch2')
    path.write_bytes(bytes(data))
    return json.dumps(convert(path))

def convert_file(path, name):
    return json.dumps(convert(Path(path)))
