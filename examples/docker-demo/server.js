const http = require('http');
const os = require('os');
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(`<h1>Hello from Docker!</h1><p>App: docker-demo</p><p>Container hostname: ${os.hostname()}</p><p>Node: ${process.version}</p><p>Time: ${new Date().toISOString()}</p>`);
});
// Port is 3002 (FIX 2026-12-27): :3000 is the PodConnect Hub (live-hub,
// Caddy :8080/hub/ proxies to 127.0.0.1:3000) and :3001 is the Pitch
// frontend — the demo must not fight production for a port.
const PORT = process.env.PORT || 3002;
server.listen(PORT, () => console.log(`docker-demo listening on :${PORT}`));
