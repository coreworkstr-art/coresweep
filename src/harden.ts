/**
 * Imported first by the command line, before any other module reads the
 * environment. The working directory belongs to the project under test, and
 * that project may be hostile.
 */

import { delimiter } from 'node:path';
import { safePath } from './programs.js';

// npm and npx put node_modules/.bin of the project in front, and Playwright and
// Docker start helpers of their own by a bare name.
process.env.PATH = safePath().join(delimiter);

// Windows would otherwise look for programs in the working directory first.
process.env.NoDefaultCurrentDirectoryInExePath = '1';

// npm and npx turn settings of the project into variables, and Playwright
// takes the directory of its browsers from them.
for (const k of Object.keys(process.env)) if (/^npm_(?:package_)?config_playwright/i.test(k)) delete process.env[k];
