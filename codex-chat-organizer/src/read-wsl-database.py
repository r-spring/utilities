"""Read only Codex thread metadata using the filesystem's native SQLite locks."""
import json
from pathlib import Path
import re
import sqlite3
import sys

home = Path(sys.argv[1])
databases = sorted(
    (p for p in home.iterdir() if re.fullmatch(r'state_\d+\.sqlite', p.name)),
    key=lambda p: int(re.search(r'\d+', p.name).group()), reverse=True,
)
if not databases:
    raise RuntimeError('No Codex thread database found')
db = sqlite3.connect(databases[0].resolve().as_uri() + '?mode=ro', uri=True, timeout=1.5)
try:
    db.execute('PRAGMA query_only=ON')
    db.row_factory = sqlite3.Row
    available = {row['name'] for row in db.execute('PRAGMA table_info(threads)')}
    if not {'id', 'cwd'}.issubset(available):
        raise RuntimeError('Unsupported Codex thread database schema')
    columns = ['id', 'cwd', 'name', 'title', 'updated_at', 'updated_at_ms', 'source',
               'originator', 'agent_path', 'archived', 'git_branch', 'rollout_path']
    # Only hardcoded column names enter SQL. The home path is a separate process argument.
    query = 'SELECT ' + ','.join(c for c in columns if c in available) + ' FROM threads'
    print(json.dumps([dict(row) for row in db.execute(query)]))
finally:
    db.close()
