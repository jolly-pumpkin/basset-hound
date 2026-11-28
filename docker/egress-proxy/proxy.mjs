// Allowlisting egress proxy for Basset sandboxes (technical design, "Security and sandboxing").
// Handles HTTP CONNECT (TLS tunnels) and absolute-URI HTTP requests. Only hosts in ALLOW_HOSTS
// (comma-separated "host" or "host:port") are reachable; everything else gets 403 and a log line.
// Optional UPSTREAM_PROXY (http://host:port) chains to a corporate or CI proxy.
import http from 'node:http';
import net from 'node:net';

const allow = (process.env.ALLOW_HOSTS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
const upstream = process.env.UPSTREAM_PROXY ? new URL(process.env.UPSTREAM_PROXY) : null;
const port = Number(process.env.PORT ?? 3128);

export function allowed(host, p) {
  const h = host.toLowerCase();
  return allow.some((a) => a === h || a === `${h}:${p}`);
}

function log(event) { process.stdout.write(JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n'); }

const server = http.createServer((req, res) => {
  let url;
  try { url = new URL(req.url); } catch { res.writeHead(400).end('absolute URI required\n'); return; }
  const p = url.port || (url.protocol === 'https:' ? '443' : '80');
  if (!allowed(url.hostname, p)) {
    log({ decision: 'deny', method: req.method, host: url.hostname, port: p });
    res.writeHead(403, { 'content-type': 'text/plain' }).end(`egress to ${url.hostname} is not allowed\n`);
    return;
  }
  log({ decision: 'allow', method: req.method, host: url.hostname, port: p });
  const target = upstream ? { host: upstream.hostname, port: upstream.port, path: req.url }
    : { host: url.hostname, port: p, path: url.pathname + url.search };
  const fwd = http.request({ ...target, method: req.method, headers: { ...req.headers, host: url.host } }, (up) => {
    res.writeHead(up.statusCode ?? 502, up.headers);
    up.pipe(res);
  });
  fwd.on('error', (e) => { if (!res.headersSent) res.writeHead(502).end(String(e.message)); });
  req.pipe(fwd);
});

server.on('connect', (req, client, head) => {
  const [host, p = '443'] = String(req.url).split(':');
  if (!host || !allowed(host, p)) {
    log({ decision: 'deny', method: 'CONNECT', host, port: p });
    client.end('HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n\r\negress not allowed\n');
    return;
  }
  log({ decision: 'allow', method: 'CONNECT', host, port: p });
  const onUp = (up) => { if (head.length) up.write(head); up.pipe(client); client.pipe(up); };
  if (upstream) {
    const up = net.connect(Number(upstream.port), upstream.hostname, () => {
      up.write(`CONNECT ${host}:${p} HTTP/1.1\r\nHost: ${host}:${p}\r\n\r\n`);
      let buf = Buffer.alloc(0);
      const onData = (d) => {
        buf = Buffer.concat([buf, d]);
        const i = buf.indexOf('\r\n\r\n');
        if (i < 0) return;
        up.off('data', onData);
        const ok = /^HTTP\/1\.[01] 200/.test(buf.subarray(0, i).toString());
        if (!ok) { client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); up.destroy(); return; }
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        const rest = buf.subarray(i + 4);
        if (rest.length) client.write(rest);
        onUp(up);
      };
      up.on('data', onData);
    });
    up.on('error', () => client.destroy());
  } else {
    const up = net.connect(Number(p), host, () => { client.write('HTTP/1.1 200 Connection Established\r\n\r\n'); onUp(up); });
    up.on('error', () => client.destroy());
  }
  client.on('error', () => {});
});

server.listen(port, '0.0.0.0', () => log({ listening: port, allow }));
