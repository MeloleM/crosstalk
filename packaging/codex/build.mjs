// Assemble the Codex plugin runtime from the maintained project sources.
// Run with: node packaging/codex/build.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const plugin = path.join(here, 'plugin');

for (const dir of ['bin', 'src']) {
  fs.rmSync(path.join(plugin, dir), { recursive: true, force: true });
  fs.cpSync(path.join(repo, dir), path.join(plugin, dir), { recursive: true });
}
fs.writeFileSync(path.join(plugin, 'package.json'), JSON.stringify({
  name: 'crosstalk-codex-plugin-runtime',
  private: true,
  type: 'module',
}, null, 2) + '\n');
console.log(`Assembled Codex plugin runtime in ${plugin}`);
