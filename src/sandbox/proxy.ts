import { createServer, request, type Server } from 'node:http';
import { connect } from 'node:net';

const HOST = /^[a-z0-9.-]+$/i;

/** Splits "host:port" as used by CONNECT. IPv6 literals are refused. */
export function parseAuthority(authority: string, fallback: number): { host: string; port: number } | undefined {
  const [host = '', port, ...rest] = authority.split(':');
  const n = port === undefined ? fallback : Number(port);
  if (rest.length || !HOST.test(host) || !Number.isInteger(n) || n < 1 || n > 65535) return undefined;
  return { host: host.toLowerCase(), port: n };
}

/** Exact host names on the standard web ports, nothing else. */
const WEB_PORTS: readonly number[] = [80, 443];

export const permitted = (t: { host: string; port: number } | undefined, allowed: ReadonlySet<string>, ports = WEB_PORTS): boolean =>
  t !== undefined && allowed.has(t.host) && ports.includes(t.port);

/** The only way out of the sandbox network. */
export async function startProxy(
  port: number,
  allowHosts: string[],
  bind = '127.0.0.1',
  log: (l: string) => void = () => {},
  ports = WEB_PORTS,
): Promise<Server> {
  const allowed = new Set(allowHosts.map((h) => h.toLowerCase()));
  const server = createServer((req, res) => {
    let u: URL;
    try {
      u = new URL(req.url ?? '');
    } catch {
      res.writeHead(400).end();
      return;
    }
    const t = parseAuthority(u.host, 80);
    if (u.protocol !== 'http:' || !permitted(t, allowed, ports)) {
      log(`denied ${req.method} ${u.host}`);
      res.writeHead(403).end('blocked by CoreSweep');
      return;
    }
    const { 'proxy-connection': _p, 'proxy-authorization': _a, ...headers } = req.headers;
    const up = request(u, { method: req.method, headers: { ...headers, host: u.host } }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.on('error', () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
    req.pipe(up);
  });
  server.on('connect', (req, client, head) => {
    const t = parseAuthority(req.url ?? '', 443);
    client.on('error', () => client.destroy());
    if (!t || !permitted(t, allowed, ports)) {
      log(`denied CONNECT ${req.url}`);
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const up = connect(t.port, t.host, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) up.write(head);
      up.pipe(client);
      client.pipe(up);
    });
    up.on('error', () => client.destroy());
    client.on('close', () => up.destroy());
  });
  await new Promise<void>((r) => server.listen(port, bind, r));
  return server;
}
