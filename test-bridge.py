"""Run: python3 test-bridge.py. Uses an isolated temporary bridge, not the live canvas."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request

with tempfile.TemporaryDirectory() as directory:
    proc = subprocess.Popen([sys.executable, str(Path(__file__).with_name('harness.py')), 'serve'],
        env={**os.environ,'TAPNOW_HARNESS_RUN_DIR':directory},stdout=subprocess.PIPE,text=True)
    try:
        startup=json.loads(proc.stdout.readline())
        config=json.loads((Path(directory)/'connection.json').read_text())
        def post(path,body,token=None,origin=None):
            headers={'Content-Type':'application/json','X-Harness-Token':token or config['token']}
            if origin: headers['Origin']=origin
            req=urllib.request.Request(config['base']+path,json.dumps(body).encode(),headers,method='POST')
            try:
                with urllib.request.urlopen(req,timeout=15) as r: return r.status,json.load(r)
            except urllib.error.HTTPError as e: return e.code,json.load(e)
        assert post('/status',{},token='bad')[0]==403
        assert post('/status',{},origin='https://evil.example')[0]==403
        meta={'canvas':'test-canvas','url':'https://app.tapnow.media/canvas/test-canvas','readonly':False,'builtinAgent':False,'nodes':0,'edges':0}
        code,registered=post('/register',meta); assert code==200
        sid=registered['session']
        assert post('/call',{'command':{'op':'agent','canvas':'test-canvas'}})[0]==400
        assert post('/call',{'command':{'op':'read','canvas':'other'}})[0]==400
        code,submitted=post('/call',{'command':{'op':'read','canvas':'test-canvas'}}); assert code==200
        assert post('/call',{'command':{'op':'read','canvas':'test-canvas'}})[0]==400
        code,polled=post('/poll',{'session':sid,'info':meta}); assert code==200
        jid=polled['job']['id']; assert jid==submitted['job']
        assert post('/checkpoint',{'session':sid,'job':jid,'snapshot':{'canvas':'wrong'}})[0]==400
        assert post('/checkpoint',{'session':sid,'job':jid,'snapshot':{'canvas':'test-canvas','nodes':[]}})[0]==200
        checkpoint=Path(directory)/f'checkpoint-{jid}.json'
        assert checkpoint.exists() and checkpoint.stat().st_mode & 0o777 == 0o600
        assert post('/result',{'session':sid,'job':jid,'ok':True,'result':{'nodes':[]}})[0]==200
        code,result=post('/job',{'job':jid}); assert result['status']=='done' and result['output']['ok']
        # Read-only prompt exports may use the sole connected page for another accessible canvas.
        code,export=post('/call',{'command':{'op':'prompts','canvas':'other'}}); assert code==200
        code,polled=post('/poll',{'session':sid,'info':meta}); assert code==200
        assert polled['job']['command']['canvas']=='other'
        assert post('/result',{'session':sid,'job':export['job'],'ok':True,'result':{}})[0]==200
        assert post('/call',{'command':{'op':'move','canvas':'other'}})[0]==400
        assert post('/register',meta)[0]==200
        assert post('/call',{'command':{'op':'prompts','canvas':'other'}})[0]==400
        print('PASS: token/origin checks, Agent rejection, canvas targeting, command ownership, checkpoints, result retrieval')
    finally:
        proc.terminate(); proc.wait(timeout=10)
