import { describe, expect, it } from 'vitest';
import { MANIFEST, ilspyNeedsDotnet } from '../src/core/toolchain/manifest.js';
import { PLATFORMS } from '../src/core/toolchain/types.js';

const ALLOWED_HOSTS = ['github.com', 'api.nuget.org', 'builds.dotnet.microsoft.com', 'downloads.sourceforge.net', 'raw.githubusercontent.com'];

describe('the pinned tool manifest', () => {
  it('pins every download by https URL, SHA-256 and size', () => {
    for (const [id, entry] of Object.entries(MANIFEST)) {
      expect(entry.id).toBe(id);
      expect(entry.license).not.toBe('');
      for (const [platform, dl] of Object.entries(entry.downloads)) {
        const where = `${id} ${platform}`;
        expect(dl.sha256, where).toMatch(/^[0-9a-f]{64}$/);
        expect(dl.size, where).toBeGreaterThan(0);
        const url = new URL(dl.url);
        expect(url.protocol, where).toBe('https:');
        expect(ALLOWED_HOSTS, where).toContain(url.host);
        // A file inside a repository changes with its branch, so only a full commit will do.
        if (url.host === 'raw.githubusercontent.com') expect(url.pathname, where).toMatch(/^\/[^/]+\/[^/]+\/[0-9a-f]{40}\//);
        expect(dl.entry, where).not.toMatch(/^\/|\.\./);
        expect(dl.url, where).toContain(entry.version.replace('+', '%2B').split('.')[0]);
      }
    }
  });

  it('covers every platform for Java and the Java decompilers, and gives ilspycmd its runtime', () => {
    for (const id of ['temurin-jre', 'temurin-jdk', 'jadx', 'vineflower', 'cfr', 'ilspycmd', 'ghidra']) {
      for (const p of PLATFORMS) expect(MANIFEST[id]?.downloads[p], `${id} ${p}`).toBeDefined();
    }
    for (const p of PLATFORMS) {
      if (ilspyNeedsDotnet(p)) expect(MANIFEST['dotnet-runtime']?.downloads[p], `dotnet-runtime ${p}`).toBeDefined();
    }
    expect(ilspyNeedsDotnet('win32-x64')).toBe(false);
    expect(ilspyNeedsDotnet('linux-x64')).toBe(false);
    expect(ilspyNeedsDotnet('darwin-arm64')).toBe(true);
    // WABT publishes no macOS x64 build.
    expect(Object.keys(MANIFEST['wabt']?.downloads ?? {}).sort()).toEqual(['darwin-arm64', 'linux-arm64', 'linux-x64', 'win32-x64']);
  });

  it('uses the Java versions the handlers expect', () => {
    expect(Number(MANIFEST['temurin-jre']?.version.split('.')[0])).toBeGreaterThanOrEqual(17);
    // Ghidra 12.2 needs Java 25.
    expect(Number(MANIFEST['temurin-jdk']?.version.split('.')[0])).toBeGreaterThanOrEqual(25);
    // The JDK download must satisfy the Ghidra download.
    expect(Number(MANIFEST['temurin-jdk']?.version.split('.')[0])).toBeGreaterThanOrEqual(MANIFEST['ghidra']?.javaMin ?? 99);
  });
});
