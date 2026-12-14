// Install bundle: runnable source (src, bin, web, test), package.json, README and license files.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildZip } from './zip.js';

export const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const INCLUDE = ['package.json', 'README.md', 'LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md', 'LICENSES', 'src', 'bin', 'web', 'test'];

function walk(dir, out) {
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

export function installKitFiles(root = PACKAGE_ROOT) {
  const files = [];
  for (const entry of INCLUDE) {
    const p = join(root, entry);
    let st;
    try { st = statSync(p); } catch { continue; }
    for (const f of st.isDirectory() ? walk(p, []) : [p]) files.push({ name: `deepsea-memory/${relative(root, f)}`, data: readFileSync(f) });
  }
  return files;
}

export function buildInstallKit(root = PACKAGE_ROOT) {
  return buildZip(installKitFiles(root));
}
