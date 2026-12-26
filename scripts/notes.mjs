// Writes the text of a GitHub release: the changelog section of the version and how to install it.
// Usage: node scripts/notes.mjs <output file>
import { readFileSync, writeFileSync } from 'node:fs';

const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
const section = readFileSync('CHANGELOG.md', 'utf8')
  .split(/^## /m)
  .find((s) => s.split('\n')[0].trim() === version);
const changes = section?.slice(section.indexOf('\n')).trim();
if (!changes) throw new Error(`CHANGELOG.md has no section for ${version}`);
const repo = 'https://github.com/coreworkstr-art/coresweep';
writeFileSync(
  process.argv[2] ?? 'notes.md',
  `${changes}

## Install

\`\`\`sh
npm install --save-dev --allow-remote=all ${repo}/releases/download/v${version}/coresweep-${version}.tgz
\`\`\`

[SECURITY.md](${repo}/blob/v${version}/SECURITY.md) describes how to check where the package came from.
`,
);
