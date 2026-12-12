#!/bin/bash
# Flint remote-access bootstrap for ModelScope AMD notebook
set -e
BASE=/mnt/workspace/wan
[ -d /mnt/workspace ] || BASE=/tmp/work
mkdir -p $BASE && cd $BASE
echo "BASE=$BASE"
if [ ! -x ./cloudflared ]; then
  curl -sL -o cloudflared https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64
  chmod +x cloudflared
fi
TOKEN=$(head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n')
echo $TOKEN > .token
cat > server.py << 'PYEOF'
import os, subprocess, json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
BASE = os.path.dirname(os.path.abspath(__file__))
TOKEN = open(os.path.join(BASE, ".token")).read().strip()
class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def _auth(self):
        return self.headers.get("X-Token") == TOKEN
    def do_GET(self):
        if not self._auth(): return self._send(403, b"forbidden")
        if self.path == "/log":
            p = os.path.join(BASE, "run.log")
            data = open(p, "rb").read()[-8000:] if os.path.exists(p) else b"no log yet"
            return self._send(200, data)
        if self.path == "/files":
            out = {}
            for root, dirs, files in os.walk(BASE):
                dirs[:] = [d for d in dirs if d not in ("DiffSynth-Studio", "modelscope_cache", "hf_cache", "models")]
                for f in files:
                    fp = os.path.join(root, f)
                    out[os.path.relpath(fp, BASE)] = os.path.getsize(fp)
            return self._send(200, json.dumps(out).encode())
        if self.path.startswith("/download/"):
            name = self.path[len("/download/"):]
            fp = os.path.normpath(os.path.join(BASE, name))
            if fp.startswith(BASE) and os.path.isfile(fp):
                return self._send(200, open(fp, "rb").read(), "application/octet-stream")
            return self._send(404, b"not found")
        return self._send(404, b"not found")
    def do_POST(self):
        if not self._auth(): return self._send(403, b"forbidden")
        if self.path == "/exec":
            n = int(self.headers.get("Content-Length", 0))
            cmd = self.rfile.read(n).decode()
            try:
                r = subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=280, cwd=BASE)
                out = f"exit {r.returncode}\n{r.stdout[-6000:]}\n{r.stderr[-3000:]}"
            except subprocess.TimeoutExpired as e:
                out = f"TIMEOUT\n{(e.stdout or b'').decode(errors='ignore')[-4000:]}"
            return self._send(200, out.encode())
        return self._send(404, b"not found")
    def _send(self, code, data, ctype="text/plain; charset=utf-8"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)
ThreadingHTTPServer(("127.0.0.1", 8901), H).serve_forever()
PYEOF
pkill -f "server.py" 2>/dev/null || true
pkill -f "cloudflared tunnel" 2>/dev/null || true
nohup python3 server.py > server.log 2>&1 &
sleep 1
nohup ./cloudflared tunnel --url http://127.0.0.1:8901 > tunnel.log 2>&1 &
for i in $(seq 1 30); do
  URL=$(grep -o "https://[a-z-]*\.trycloudflare\.com" tunnel.log | head -1)
  [ -n "$URL" ] && break
  sleep 2
done
echo "FLINT_TUNNEL_URL=$URL"
echo "FLINT_TOKEN=$TOKEN"
echo "把上面两行发给 Flint"
