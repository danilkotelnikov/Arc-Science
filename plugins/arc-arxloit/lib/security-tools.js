import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST = path.join(ROOT, 'data', 'security-tools', 'security-tools.json');

export function loadSecurityToolsManifest() {
  const value = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  const tools = Array.isArray(value.tools) ? value.tools : [];
  return { ...value, tools };
}

export function listSecurityTools() {
  const manifest = loadSecurityToolsManifest();
  return manifest.tools.map((tool) => {
    const archive = path.join(ROOT, 'data', 'security-tools', String(tool.archive || '').replace(/^archives\//, 'archives/'));
    return { ...tool, scope: manifest.scope || 'redroom', archivePresent: fs.existsSync(archive), archiveBytes: fs.existsSync(archive) ? fs.statSync(archive).size : 0 };
  });
}

export function findSecurityTool(id) {
  return listSecurityTools().find((tool) => tool.id === id) || null;
}
