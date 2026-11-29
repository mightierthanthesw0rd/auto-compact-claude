// Static checks for the handoff skill, the plugin version and the option defaults. No dependencies.
import { readFileSync, existsSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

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

// Review M5: the manifest's option defaults must equal the reducer's (normalizeConfig({}), entry 17).
// Node strips the types; the hook below adds the `.ts` the reducer's own imports leave out.
if (pluginText !== null) {
  register('data:text/javascript,' + encodeURIComponent(
    "export async function resolve(s, c, next) { if (/^\\.\\.?\\//.test(s) && !/\\.[cm]?[jt]s$/.test(s)) s += '.ts'; return next(s, c) }"));
  try {
    const { normalizeConfig } = await import(pathToFileURL(join(root, 'hooks/lib/reducer.ts')).href);
    const reducerDefaults = normalizeConfig({});
    const manifestDefaults = Object.fromEntries(
      Object.entries(JSON.parse(pluginText).userConfig ?? {}).map(([key, option]) => [key, option.default]),
    );
    const keys = [...new Set([...Object.keys(reducerDefaults), ...Object.keys(manifestDefaults)])];
    for (const key of keys) {
      if (reducerDefaults[key] !== manifestDefaults[key]) {
        failures.push(`default mismatch: ${key}: plugin.json=${manifestDefaults[key]} normalizeConfig({})=${reducerDefaults[key]}`);
      }
    }
  } catch (err) {
    failures.push(`defaults check: ${err.message}`);
  }
}

if (failures.length > 0) {
  for (const line of failures) console.log(line);
  process.exit(1);
}
console.log('check-skill: ok');
