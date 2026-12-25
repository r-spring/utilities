import { createHash } from 'node:crypto';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { writeFile } from './tmp.js';

/**
 * A folder that looks like a Java installation to the toolbox: `bin/java` and a
 * `release` file. It is never run; the toolbox reads the version from `release`.
 */
export async function fakeJava(home: string, version: string, jdk = false): Promise<string> {
  const modules = jdk ? 'java.base java.compiler jdk.compiler' : 'java.base java.desktop';
  await writeFile(home, 'release', `JAVA_VERSION="${version}"\nMODULES="${modules}"\n`);
  await writeFile(home, `bin/${process.platform === 'win32' ? 'java.exe' : 'java'}`, '');
  return home;
}

export function sha256(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export interface FileServer {
  url(name: string): string;
  /** Requests per path. */
  hits: Map<string, number>;
  close(): Promise<void>;
}

/** Serve fixed files over HTTP on 127.0.0.1, with an optional delay before each body. */
export async function serveFiles(files: Record<string, Uint8Array | string>, opts: { delayMs?: number } = {}): Promise<FileServer> {
  const hits = new Map<string, number>();
  const server = http.createServer((req, res) => {
    const name = (req.url ?? '/').replace(/^\//, '');
    hits.set(name, (hits.get(name) ?? 0) + 1);
    const body = files[name];
    if (body === undefined) {
      res.writeHead(404).end('not found');
      return;
    }
    const send = (): void => {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': Buffer.byteLength(body) });
      res.end(body);
    };
    if (opts.delayMs) setTimeout(send, opts.delayMs);
    else send();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: (name) => `http://127.0.0.1:${port}/${name}`,
    hits,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export function exeName(name: string): string {
  return process.platform === 'win32' ? `${name}.exe` : name;
}

export function joinAll(root: string, rel: string): string {
  return path.join(root, ...rel.split('/'));
}
