#!/usr/bin/env python3
"""Index open TapNow canvases and copy matching saved material between them."""
import argparse, json, os, re, subprocess, sys, time, uuid
import urllib.request
from pathlib import Path
from urllib.parse import urlparse

ROOT = Path(__file__).resolve().parent
RUN = Path(os.environ.get("TAPNOW_HARNESS_RUN_DIR", ROOT / ".harness-run"))
INDEX = RUN / "global-index.json"
UUID_RE = re.compile(r"^/canvas/([a-f0-9-]{36})/?$", re.I)
FLOW_RE = re.compile(r"^/tapflow/view/([a-z0-9-]+)/?$", re.I)

def chrome_tabs():
    script = '''tell application "Google Chrome"
set output to ""
repeat with w in windows
repeat with t in tabs of w
if (URL of t contains "tapnow.ai" or URL of t contains "tapnow.media") then set output to output & (id of t as text) & "|||" & (title of t) & "|||" & (URL of t) & linefeed
end repeat
end repeat
return output
end tell'''
    out = subprocess.run(["osascript", "-e", script], capture_output=True, text=True, check=True).stdout
    rows = []
    for line in out.splitlines():
        bits = line.split("|||", 2)
        if len(bits) != 3: continue
        parsed = urlparse(bits[2]); match = UUID_RE.match(parsed.path) or FLOW_RE.match(parsed.path)
        if match:
            canvas = match.group(1) if UUID_RE.match(parsed.path) else "tapflow:" + match.group(1)
            rows.append({"tab": int(bits[0]), "title": bits[1], "url": bits[2], "canvas": canvas,
                         "readonly": canvas.startswith("tapflow:")})
    return rows

def run(*args, timeout=120):
    return subprocess.run([sys.executable, str(ROOT / "harness.py"), *map(str, args)],
                          capture_output=True, text=True, timeout=timeout, check=True)

def json_out(text):
    return json.loads(text.strip())

def ensure_service():
    RUN.mkdir(mode=0o700, exist_ok=True)
    if (RUN / "connection.json").exists():
        try:
            cfg = json.loads((RUN / "connection.json").read_text())
            req = urllib.request.Request(cfg["base"] + "/status", data=b"{}",
                headers={"Content-Type": "application/json", "X-Harness-Token": cfg["token"]})
            urllib.request.urlopen(req, timeout=1).read()
            return None
        except (OSError, ValueError, KeyError): pass
    proc = subprocess.Popen([sys.executable, str(ROOT / "harness.py"), "serve"],
                            env={**os.environ, "TAPNOW_HARNESS_RUN_DIR": str(RUN)},
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    line = proc.stdout.readline()
    if not line: proc.kill(); raise RuntimeError("harness service failed to start")
    return proc

def connect_tabs(tabs):
    try:
        live = json.loads(run("status", timeout=10).stdout).get("sessions", [])
        connected = {s.get("canvas") for s in live if time.time() - s.get("lastSeen", 0) < 25}
    except (OSError, ValueError, subprocess.CalledProcessError):
        connected = set()
    for tab in tabs:
        if tab["canvas"] in connected:
            continue
        try: run("connect", "--tab", tab["tab"], "--canvas", tab["canvas"], timeout=30)
        except subprocess.CalledProcessError as e:
            tab["error"] = e.stderr.strip() or e.stdout.strip()

def snapshot(tab):
    result = json_out(run("call", json.dumps({"op": "read", "canvas": tab["canvas"]})).stdout)
    if result.get("status") != "done" or not result.get("output", {}).get("ok"):
        raise ValueError(result.get("output", {}).get("error", "read failed"))
    return result["output"]["result"]

def rebuild(tabs):
    records = []
    for tab in tabs:
        if "error" in tab: continue
        try:
            snap = snapshot(tab)
            prompts = json_out(run("export-prompts", "--canvas", tab["canvas"], "--output", RUN / ("prompts-" + tab["canvas"].replace(":", "_"))).stdout)
            records.append({**tab, "capturedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                            "nodes": snap.get("nodes", []), "edges": snap.get("edges", []),
                            "rows": json.loads((RUN / ("prompts-" + tab["canvas"].replace(":", "_") ) / "prompts.json").read_text()).get("rows", [])})
        except (subprocess.CalledProcessError, OSError, ValueError) as e:
            tab["error"] = str(e)
    data = {"updatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "builtinAgent": False,
            "scope": "open connected TapNow tabs", "canvases": records}
    RUN.mkdir(mode=0o700, exist_ok=True)
    INDEX.write_text(json.dumps(data, ensure_ascii=False, indent=2))
    INDEX.chmod(0o600)
    return data

def search(term, limit=20):
    data = json.loads(INDEX.read_text())
    q = term.casefold(); hits = []
    for canvas in data.get("canvases", []):
        for row in canvas.get("rows", []):
            blob = json.dumps(row, ensure_ascii=False).casefold()
            if q not in blob: continue
            hits.append({"canvas": canvas["canvas"], "title": canvas.get("title", ""),
                         "node": row.get("node_id"), "type": row.get("type"),
                         "prompt_status": row.get("prompt_status"), "prompt": row.get("prompt"),
                         "source_url": canvas.get("url"), "score": blob.count(q)})
    return sorted(hits, key=lambda x: x["score"], reverse=True)[:limit]

def copy_node(source, node_id, target):
    src = next(c for c in json.loads(INDEX.read_text())["canvases"] if c["canvas"] == source)
    dst = next(c for c in json.loads(INDEX.read_text())["canvases"] if c["canvas"] == target)
    node = next(n for n in src["nodes"] if n["id"] == node_id)
    if node.get("parentId") or node.get("parent_id"): raise ValueError("Copy a root node or copy its group explicitly")
    copied = dict(node); copied["id"] = str(uuid.uuid4()); copied.pop("selected", None); copied.pop("dragging", None)
    # React Flow import accepts the current node shape; place beside the target's right edge.
    copied["position"] = {"x": max((n.get("position", {}).get("x", 0) for n in dst["nodes"]), default=0) + 80,
                           "y": max((n.get("position", {}).get("y", 0) for n in dst["nodes"]), default=0) + 80}
    command = {"op": "import_graph", "canvas": target, "transaction": "global-copy-" + str(uuid.uuid4()),
               "beforeNodes": dst["nodes"], "beforeEdges": dst["edges"], "nodes": [copied], "edges": []}
    result = json_out(run("call", json.dumps(command), timeout=90).stdout)
    return {"source": source, "sourceNode": node_id, "target": target, "copiedNode": copied["id"], "result": result}

def main():
    p = argparse.ArgumentParser(description=__doc__); s = p.add_subparsers(dest="cmd", required=True)
    s.add_parser("once", help="manually refresh the index once")
    q = s.add_parser("search"); q.add_argument("term"); q.add_argument("--limit", type=int, default=20)
    c = s.add_parser("copy"); c.add_argument("source"); c.add_argument("node"); c.add_argument("target")
    args = p.parse_args()
    if args.cmd == "once":
        service = ensure_service()
        try:
            tabs = chrome_tabs(); connect_tabs(tabs); data = rebuild(tabs)
            print(json.dumps({"index": str(INDEX), "canvases": len(data["canvases"]), "builtinAgent": False}, ensure_ascii=False), flush=True)
        finally:
            if service: service.terminate()
    elif args.cmd == "search":
        # Index only on demand; idle monitoring no longer polls every 15 seconds.
        service = ensure_service()
        try:
            tabs = chrome_tabs(); connect_tabs(tabs); rebuild(tabs)
            print(json.dumps(search(args.term, args.limit), ensure_ascii=False, indent=2))
        finally:
            if service: service.terminate()
    else: print(json.dumps(copy_node(args.source, args.node, args.target), ensure_ascii=False, indent=2))

if __name__ == "__main__":
    try: main()
    except (OSError, ValueError, StopIteration, subprocess.CalledProcessError) as e:
        print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False)); raise SystemExit(1)
