// Static checks for the handoff skill and the plugin version. No dependencies.
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const failures = [];

const read = (rel) => {
  const path = join(root, rel);
  if (!existsSync(path)) {
    failures.push(`missing file: ${rel}`);
    return null;
  }
  return readFileSync(path, 'utf8');
};

const skill = read('skills/handoff/SKILL.md');
const constants = read('hooks/lib/constants.ts');
const pluginText = read('.claude-plugin/plugin.json');

if (skill !== null) {
  const frontMatter = skill.match(/^---\n([\s\S]*?)\n---/);
  if (!frontMatter || !/^name: handoff\s*$/m.test(frontMatter[1])) {
    failures.push('SKILL.md: front matter lacks "name: handoff"');
  }
  for (const token of [
    'HANDOFF-READY:',
    'NOT-NOW:',
    'MEMORY-WRITTEN:',
    'auto-compact',
    'handoff.md',
    'session-rules.md',
    'handoff.prev1.md',
  ]) {
    if (!skill.includes(token)) failures.push(`SKILL.md: missing "${token}"`);
  }
}

if (constants !== null && pluginText !== null) {
  const match = constants.match(/export const PLUGIN_VERSION\s*=\s*'([^']+)'/);
  if (!match) {
    failures.push('constants.ts: PLUGIN_VERSION not found');
  } else {
    let manifestVersion;
    try {
      manifestVersion = JSON.parse(pluginText).version;
    } catch (err) {
      failures.push(`plugin.json: invalid JSON (${err.message})`);
    }
    if (manifestVersion !== undefined && match[1] !== manifestVersion) {
      failures.push(
        `version mismatch: constants.ts PLUGIN_VERSION=${match[1]} plugin.json version=${manifestVersion}`,
      );
    }
  }
}

if (failures.length > 0) {
  for (const line of failures) console.log(line);
  process.exit(1);
}
console.log('check-skill: ok');
