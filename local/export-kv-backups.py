"""Export verified Cloudflare KV backup objects referenced by a D1 SQL export.

Run from home-backend with the restored SQLite database and a private target dir.
The original Cloudflare objects and database are never modified.
"""

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("database", type=Path)
    parser.add_argument("destination", type=Path)
    parser.add_argument("--namespace-id", required=True)
    args = parser.parse_args()

    os.umask(0o077)
    args.destination.mkdir(parents=True, exist_ok=True, mode=0o700)
    args.destination.chmod(0o700)
    with sqlite3.connect(args.database) as connection:
        rows = connection.execute(
            "SELECT id, object_key, checksum FROM backup_runs WHERE status = 'success' ORDER BY created_at"
        ).fetchall()

    def export(row):
        backup_id, key, checksum = row
        if key != f"snapshot/{backup_id}":
            raise ValueError(f"Unexpected backup key for {backup_id}")
        target = args.destination / f"{backup_id}.json"
        if target.exists() and hashlib.sha256(target.read_bytes()).hexdigest() == checksum:
            return backup_id
        result = subprocess.run(
            ["npx", "wrangler", "kv", "key", "get", key, "--namespace-id", args.namespace_id, "--remote", "--text"],
            check=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        # Wrangler prints one newline after the stored text value.
        content = result.stdout.removesuffix(b"\n")
        if hashlib.sha256(content).hexdigest() != checksum:
            raise ValueError(f"Checksum mismatch for {backup_id}")
        snapshot = json.loads(content)
        if snapshot.get("format") != "home-full-backup" or not isinstance(snapshot.get("tables"), dict):
            raise ValueError(f"Invalid backup format for {backup_id}")
        with tempfile.NamedTemporaryFile(dir=args.destination, prefix=f".{backup_id}.", suffix=".tmp", delete=False) as stream:
            temporary = Path(stream.name)
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, target)
        return backup_id

    with ThreadPoolExecutor(max_workers=4) as pool:
        futures = [pool.submit(export, row) for row in rows]
        for index, future in enumerate(as_completed(futures), 1):
            future.result()
            print(f"Verified {index}/{len(rows)} backup objects", flush=True)


if __name__ == "__main__":
    main()
