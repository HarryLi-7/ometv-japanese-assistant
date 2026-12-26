import http.server
import socketserver
import urllib.request
import json
import os
import subprocess

PORT = 8080
DIRECTORY = os.path.dirname(os.path.abspath(__file__))

def get_keychain_key():
    try:
        return subprocess.check_output(['security', 'find-generic-password', '-s', 'DEEPL_API_KEY', '-w'], text=True).strip()
    except Exception:
        return os.environ.get('DEEPL_API_KEY', '')

class MockServerHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=DIRECTORY, **kwargs)

    def do_POST(self):
        if self.path == '/api/deepl':
            content_length = int(self.headers.get('Content-Length', 0))
            post_data = self.rfile.read(content_length)
            
            try:
                req_json = json.loads(post_data.decode('utf-8'))
                text = req_json.get('text', '')
                target_lang = req_json.get('target_lang', 'JA')
                api_key = req_json.get('key') or get_keychain_key()

                # 本地转发给 DeepL 官方端点（免费版 :fx 走 api-free，付费版走 api）
                deepl_url = (
                    'https://api-free.deepl.com/v2/translate'
                    if str(api_key).strip().endswith(':fx')
                    else 'https://api.deepl.com/v2/translate'
                )
                payload = json.dumps({
                    'text': [text],
                    'target_lang': target_lang.upper()
                }).encode('utf-8')

                req = urllib.request.Request(
                    deepl_url,
                    data=payload,
                    headers={
                        'Authorization': f'DeepL-Auth-Key {api_key}',
                        'Content-Type': 'application/json'
                    }
                )

                with urllib.request.urlopen(req, timeout=5) as response:
                    res_body = response.read()
                    data = json.loads(res_body.decode('utf-8'))
                    translated = data['translations'][0]['text']

                    self.send_response(200)
                    self.send_header('Content-Type', 'application/json')
                    self.send_header('Access-Control-Allow-Origin', '*')
                    self.end_headers()
                    self.wfile.write(json.dumps({'success': True, 'text': translated}).encode('utf-8'))
                    return
            except Exception as e:
                self.send_response(500)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Access-Control-Allow-Origin', '*')
                self.end_headers()
                self.wfile.write(json.dumps({'success': False, 'error': str(e)}).encode('utf-8'))
                return

        return super().do_POST()

    def do_OPTIONS(self):
        self.send_response(200)
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type, Authorization')
        self.end_headers()

if __name__ == '__main__':
    socketserver.TCPServer.allow_reuse_address = True
    with socketserver.TCPServer(("", PORT), MockServerHandler) as httpd:
        print(f"Mock server serving at http://localhost:{PORT}")
        httpd.serve_forever()
