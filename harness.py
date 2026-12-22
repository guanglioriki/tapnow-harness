#!/usr/bin/env python3
"""Local JSON command bridge for a TapNow page. Python standard library only."""
import argparse
import collections
import csv
import json
import os
import re
from pathlib import Path
import secrets
import subprocess
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = Path(__file__).resolve().parent
RUN = Path(os.environ.get('TAPNOW_HARNESS_RUN_DIR', ROOT / '.harness-run'))
STATE = RUN / 'connection.json'
ORIGINS = {'https://app.tapnow.ai', 'https://app.tapnow.media'}
OPS = {'info', 'read', 'verify', 'adapter_info', 'native_batch', 'prompts', 'analyze_images', 'analyze_assets', 'create_canvas', 'rename', 'text', 'move', 'layout', 'create_text', 'group', 'ungroup', 'undo', 'import_graph', 'connect', 'dedupe', 'generation_info', 'configure_generation', 'generate', 'viewport', 'upload_remote', 'upload_data', 'update_node', 'delete_nodes', 'delete_edges'}
MAX_BODY = 32 * 1024 * 1024


def save(path, value):
    raw = json.dumps(value, ensure_ascii=False, indent=2)
    with open(path, 'w', encoding='utf-8', opener=lambda p, f: os.open(p, f, 0o600)) as file:
        file.write(raw)


def serve(port):
    RUN.mkdir(mode=0o700, exist_ok=True)
    token = secrets.token_urlsafe(32)
    sessions, jobs = {}, {}
    condition = threading.Condition()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass  # Do not log bridge tokens or canvas contents.

        def reply(self, status, data):
            raw = json.dumps(data, ensure_ascii=False).encode()
            self.send_response(status)
            origin = self.headers.get('Origin')
            if origin in ORIGINS:
                self.send_header('Access-Control-Allow-Origin', origin)
                self.send_header('Vary', 'Origin')
            self.send_header('Access-Control-Allow-Headers', 'Content-Type, X-Harness-Token')
            self.send_header('Access-Control-Allow-Methods', 'POST, OPTIONS')
            self.send_header('Access-Control-Allow-Private-Network', 'true')
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Content-Length', str(len(raw)))
            self.end_headers()
            try:
                self.wfile.write(raw)
            except (BrokenPipeError, ConnectionResetError):
                pass

        def do_OPTIONS(self):
            if self.headers.get('Origin') not in ORIGINS:
                return self.reply(403, {'error': 'Origin denied'})
            self.reply(200, {})

        def do_POST(self):
            origin = self.headers.get('Origin')
            if origin is not None and origin not in ORIGINS:
                return self.reply(403, {'error': 'Origin denied'})
            if not secrets.compare_digest(self.headers.get('X-Harness-Token', ''), token):
                return self.reply(403, {'error': 'Token required'})
            try:
                length = int(self.headers.get('Content-Length', '0'))
                if not 0 < length <= MAX_BODY:
                    raise ValueError('Invalid body size')
                body = json.loads(self.rfile.read(length))
                if not isinstance(body, dict):
                    raise ValueError('JSON object required')
                result = self.route(body)
                self.reply(200, result)
            except (ValueError, KeyError, TypeError) as error:
                self.reply(400, {'error': str(error)})
            except Exception as error:
                self.reply(500, {'error': str(error)})

        def route(self, body):
            with condition:
                if self.path == '/register':
                    if body.get('url','').split('/')[2:3] not in [['app.tapnow.ai'],['app.tapnow.media']]:
                        raise ValueError('Invalid TapNow URL')
                    if body.get('builtinAgent') is not False:
                        raise ValueError('Agent access must be disabled')
                    sid = secrets.token_hex(12)
                    sessions[sid] = {**body, 'session': sid, 'lastSeen': time.time(), 'queue': collections.deque()}
                    return {'session': sid}
                if self.path == '/status':
                    return {'sessions': [{k:v for k,v in s.items() if k != 'queue'} for s in sessions.values()], 'builtinAgent': False}
                if self.path == '/call':
                    command = body.get('command')
                    if not isinstance(command, dict) or command.get('op') not in OPS:
                        raise ValueError('Unsupported command; Agent calls and arbitrary eval are not supported')
                    canvas = command.get('canvas')
                    if not isinstance(canvas, str) or not canvas:
                        raise ValueError('Exact canvas ID required')
                    candidates = [s for s in sessions.values() if s.get('canvas') == canvas and time.time()-s['lastSeen'] < 25]
                    if not candidates and command['op'] == 'prompts':
                        live = [s for s in sessions.values() if time.time()-s['lastSeen'] < 25]
                        if len(live) == 1:
                            candidates = live
                    if not candidates:
                        raise ValueError(f'Expected one connected page for canvas, got 0')
                    # ponytail: duplicate tabs can register the same canvas; use the newest live page.
                    session = max(candidates, key=lambda s: s.get('lastSeen', 0))
                    if session.get('readonly') and command['op'] not in {'info', 'read', 'verify', 'adapter_info', 'prompts', 'analyze_images', 'analyze_assets', 'generation_info'}:
                        raise ValueError('Read-only page')
                    if session.get('active') or session['queue']:
                        raise ValueError('Canvas has an unfinished command; inspect its result before retrying')
                    jid = secrets.token_hex(12)
                    jobs[jid] = {'id':jid, 'session':session['session'], 'command':command, 'status':'queued'}
                    session['queue'].append(jid)
                    condition.notify_all()
                    return {'job':jid}
                if self.path == '/job':
                    job = jobs[body['job']]
                    return {k:v for k,v in job.items() if k != 'session'}
                sid = body.get('session')
                if sid not in sessions:
                    raise ValueError('Unknown browser session')
                session = sessions[sid]
                session['lastSeen'] = time.time()
                if self.path == '/poll':
                    if body.get('info',{}).get('canvas') != session['canvas']:
                        raise ValueError('Browser canvas identity changed')
                    session.update({k:body['info'][k] for k in ('nodes','edges','readonly') if k in body.get('info',{})})
                    condition.wait_for(lambda: bool(session['queue']), timeout=10)
                    session['lastSeen'] = time.time()
                    if not session['queue']:
                        return {'job':None}
                    job = jobs[session['queue'].popleft()]
                    job['status'] = 'running'
                    session['active'] = job['id']
                    return {'job':{'id':job['id'], 'command':job['command']}}
                job = jobs[body['job']]
                if job['session'] != sid or session.get('active') != job['id']:
                    raise ValueError('Command ownership mismatch')
                if self.path == '/checkpoint':
                    if body['snapshot'].get('canvas') != session['canvas']:
                        raise ValueError('Checkpoint canvas mismatch')
                    path = RUN / f"checkpoint-{job['id']}.json"
                    save(path, body['snapshot'])
                    job['checkpoint'] = str(path)
                    return {'saved':True}
                if self.path == '/result':
                    job.update(status='done', output={k:body[k] for k in ('ok','result','error') if k in body})
                    save(RUN / f"result-{job['id']}.json", job)
                    session.pop('active',None)
                    condition.notify_all()
                    return {'saved':True}
                raise ValueError('Unknown route')

    server = ThreadingHTTPServer(('127.0.0.1', port), Handler)
    base = f'http://127.0.0.1:{server.server_port}'
    save(STATE, {'base':base,'token':token,'pid':os.getpid()})
    source = (ROOT / 'page-harness.js').read_text()
    bootstrap = source + f'\nawait window.tapHarness.connect({json.dumps(base)}, {json.dumps(token)});\n'
    target = RUN / 'bootstrap.js'
    with open(target, 'w', encoding='utf-8', opener=lambda p, f: os.open(p, f, 0o600)) as file:
        file.write(bootstrap)
    target.chmod(0o600)
    print(json.dumps({'listening':base,'bootstrap':str(target),'builtinAgent':False}),flush=True)
    try:
        server.serve_forever()
    finally:
        server.server_close()


def request(path, body):
    config = json.loads(STATE.read_text())
    req = urllib.request.Request(config['base']+path, data=json.dumps(body).encode(),
        headers={'Content-Type':'application/json','X-Harness-Token':config['token']},method='POST')
    try:
        with urllib.request.urlopen(req,timeout=15) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        raise ValueError(json.load(error).get('error',str(error))) from error


def connect_chrome(tab, canvas):
    if tab <= 0 or not canvas:
        raise ValueError('Exact Chrome tab and canvas IDs required')
    # Apple Events executes in an isolated world; a script element loads the adapter into the app world.
    code = (RUN / 'bootstrap.js').read_text()
    marker = 'connected:' + secrets.token_hex(8)
    path = '/tapflow/view/' + canvas[8:] if canvas.startswith('tapflow:') else '/canvas/' + canvas
    guard = f'if(!{json.dumps(sorted(ORIGINS))}.includes(location.origin)||location.pathname!=={json.dumps(path)})throw Error("Wrong canvas");'
    main = '(async()=>{try{' + guard + code + ';document.documentElement.dataset.tapHarnessConnection=' + json.dumps(marker) + ';}catch(e){document.documentElement.dataset.tapHarnessConnection="error: "+e.message;}})()'
    loader = '(()=>{' + guard + 'document.documentElement.dataset.tapHarnessConnection="pending";const s=document.createElement("script");s.textContent=' + json.dumps(main) + ';document.documentElement.appendChild(s);s.remove();return "installed";})()'
    inject = RUN / 'inject.js'
    inject.write_text(loader); inject.chmod(0o600)
    script = '''on run argv
set js to read (POSIX file (item 2 of argv)) as «class utf8»
tell application "Google Chrome"
repeat with w in windows
repeat with t in tabs of w
if (id of t as text) is (item 1 of argv as text) then return execute t javascript js
end repeat
end repeat
end tell
error "Chrome tab not found"
end run'''
    def run(file):
        result=subprocess.run(['osascript','-e',script,str(tab),str(file.resolve())],capture_output=True,text=True,timeout=15)
        if result.returncode: raise ValueError(result.stderr.strip())
        return result.stdout.strip()
    if run(inject) != 'installed': raise ValueError('Chrome did not execute the harness loader')
    status=RUN/'connect-status.js'
    status.write_text('document.documentElement.dataset.tapHarnessConnection')
    for _ in range(40):
        value=run(status)
        if value==marker: return
        if value.startswith('error:'): raise ValueError(value)
        time.sleep(.25)
    raise ValueError('Connection not confirmed; inspect bridge status before reconnecting')


def navigate_chrome(tab, canvas):
    """Navigate an existing Chrome tab through the same external harness bridge."""
    if tab <= 0 or not canvas or not re.fullmatch(r'[a-f\d-]{36}', canvas, re.I):
        raise ValueError('Exact Chrome tab and canvas IDs required')
    target = f'https://app.tapnow.media/canvas/{canvas}'
    script = '''on run argv
set js to "location.href=" & quoted form of (item 2 of argv) & "; 'navigating'"
tell application "Google Chrome"
repeat with w in windows
repeat with t in tabs of w
if (id of t as text) is (item 1 of argv as text) then return execute t javascript js
end repeat
end repeat
end tell
error "Chrome tab not found"
end run'''
    result = subprocess.run(['osascript','-e',script,str(tab),target],capture_output=True,text=True,timeout=15)
    if result.returncode: raise ValueError(result.stderr.strip())
    url_script = '''on run argv
tell application "Google Chrome"
repeat with w in windows
repeat with t in tabs of w
if (id of t as text) is (item 1 of argv as text) then return URL of t
end repeat
end repeat
end tell
error "Chrome tab not found"
end run'''
    for _ in range(80):
        check = subprocess.run(['osascript','-e',url_script,str(tab)],capture_output=True,text=True,timeout=15)
        if check.returncode == 0 and check.stdout.strip().rstrip('/') == target:
            break
        time.sleep(.25)
    else:
        raise ValueError('Chrome did not reach the created canvas URL')
    # URL navigation can finish before React Flow mounts; wait for the page
    # surface that context() requires before injecting the new bridge.
    ready_script = '''on run argv
tell application "Google Chrome"
repeat with w in windows
repeat with t in tabs of w
if (id of t as text) is (item 1 of argv as text) then return execute t javascript "Boolean(document.querySelector('.react-flow__pane, .react-flow__node'))"
end repeat
end repeat
end tell
error "Chrome tab not found"
end run'''
    for _ in range(120):
        check = subprocess.run(['osascript','-e',ready_script,str(tab)],capture_output=True,text=True,timeout=15)
        if check.returncode == 0 and check.stdout.strip().lower() == 'true':
            return
        time.sleep(.25)
    raise ValueError('Created canvas URL loaded but React Flow surface did not mount')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest='action',required=True)
    service = sub.add_parser('serve'); service.add_argument('--port',type=int,default=0)
    sub.add_parser('status')
    connection = sub.add_parser('connect', help='Load the harness through Chrome Apple Events; JavaScript permission must be enabled')
    connection.add_argument('--tab',type=int,required=True)
    connection.add_argument('--canvas',required=True)
    create = sub.add_parser('create-canvas', help='Create a private canvas with the native page API, navigate the tab, and reconnect the harness')
    create.add_argument('--tab',type=int,required=True)
    create.add_argument('--canvas',required=True,help='Currently connected editable source canvas')
    create.add_argument('--name',required=True)
    create.add_argument('--description')
    create.add_argument('--timeout',type=float,default=45)
    call = sub.add_parser('call'); call.add_argument('command',help='JSON object or @file.json')
    call.add_argument('--timeout',type=float,default=45)
    job = sub.add_parser('job'); job.add_argument('id')
    export = sub.add_parser('export-prompts', help='Read every saved image/video node prompt with one command')
    export.add_argument('--canvas',required=True)
    export.add_argument('--output',type=Path,required=True)
    export.add_argument('--timeout',type=float,default=90)
    args = parser.parse_args()
    if args.action == 'serve':
        return serve(args.port)
    if args.action == 'connect':
        connect_chrome(args.tab,args.canvas)
        print(json.dumps({'connected':True,'canvas':args.canvas,'builtinAgent':False}))
        return
    if args.action == 'create-canvas':
        command={'op':'create_canvas','canvas':args.canvas,'name':args.name,'description':args.description or args.name}
        queued=request('/call',{'command':command}); jid=queued['job']; deadline=time.monotonic()+args.timeout
        while time.monotonic() < deadline:
            result=request('/job',{'job':jid})
            if result['status']=='done': break
            time.sleep(.2)
        else: raise ValueError(f'Create job {jid} timed out; inspect it before retrying')
        output=result.get('output',{})
        if not output.get('ok'): raise ValueError(output.get('error','Canvas creation failed'))
        created=output.get('result',{}); new_canvas=created.get('canvas_id')
        if not new_canvas: raise ValueError('Canvas creation returned no ID')
        navigate_chrome(args.tab,new_canvas); connect_chrome(args.tab,new_canvas)
        print(json.dumps({'created':True,'connected':True,'canvas':new_canvas,'source_canvas':args.canvas,'job':jid,'builtinAgent':False},ensure_ascii=False))
        return
    if args.action == 'status':
        result = request('/status',{})
    elif args.action == 'job':
        result = request('/job',{'job':args.id})
    else:
        if args.action == 'export-prompts':
            command = {'op':'prompts','canvas':args.canvas}
        else:
            raw = Path(args.command[1:]).read_text() if args.command.startswith('@') else args.command
            command = json.loads(raw)
        result = request('/call',{'command':command})
        jid = result['job']; deadline = time.monotonic()+args.timeout
        while time.monotonic() < deadline:
            result = request('/job',{'job':jid})
            if result['status'] == 'done':
                break
            time.sleep(.2)
        else:
            result = {'job':jid,'status':'unknown','error':'Timed out; inspect this job. Do not repeat a write command.'}
    if args.action == 'export-prompts' and result.get('output',{}).get('ok'):
        data=result['output']['result']
        args.output.mkdir(parents=True,exist_ok=True)
        save(args.output/'prompts.json',data)
        summary={k:v for k,v in data.items() if k not in {'rows','rawNodes'}}
        summary['job']=result['id']
        summary['output']=str(args.output.resolve())
        save(args.output/'summary.json',summary)
        columns=['node_id','type','title','prompt_status','prompt_characters','model','data_type','parent_id','prompt','prompt_fields']
        with open(args.output/'prompts.csv','w',encoding='utf-8-sig',newline='') as file:
            writer=csv.DictWriter(file,columns,extrasaction='ignore');writer.writeheader()
            for row in data['rows']:
                values={**row,'prompt_fields':json.dumps(row['prompt_fields'],ensure_ascii=False)}
                # CSV must not execute formulas when the user opens untrusted canvas text in Excel.
                for key,value in values.items():
                    if isinstance(value,str) and value.lstrip().startswith(('=','+','-','@','\t','\r')):
                        values[key]="'"+value
                writer.writerow(values)
        print(json.dumps(summary,ensure_ascii=False,indent=2))
    else:
        print(json.dumps(result,ensure_ascii=False,indent=2))
    if result.get('status') == 'unknown' or result.get('output',{}).get('ok') is False or result.get('output',{}).get('result',{}).get('persisted') is False:
        raise SystemExit(1)


if __name__ == '__main__':
    try:
        main()
    except (ValueError,OSError) as error:
        print(json.dumps({'ok':False,'error':str(error)},ensure_ascii=False))
        raise SystemExit(1)
