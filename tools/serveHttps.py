# Serve the demo over HTTPS with a self-signed certificate - so other devices on the network (a phone) can use the
# microphone, which browsers allow only on secure pages. Each device warns about the certificate once.
# usage: python3 tools/serveHttps.py <port> <bind> <cert.pem> <key.pem>
import http.server
import ssl
import sys

port, bind, cert, key = sys.argv[1:]
server = http.server.ThreadingHTTPServer((bind, int(port)), http.server.SimpleHTTPRequestHandler)
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain(cert, key)
server.socket = context.wrap_socket(server.socket, server_side=True)
print(f'Serving HTTPS on {bind} port {port} - https://localhost:{port}/', flush=True)
try:
    server.serve_forever()
except KeyboardInterrupt:
    pass
