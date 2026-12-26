const http = require('http');
const os = require('os');
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(`<h1>Hello from Docker!</h1><p>App: docker-demo</p><p>Container hostname: ${os.hostname()}</p><p>Node: ${process.version}</p><p>Time: ${new Date().toISOString()}</p>`);
});
server.listen(3000, () => console.log('docker-demo listening on :3000'));
