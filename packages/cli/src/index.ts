import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { Command } from 'commander';
import { scanRoutes } from '@lightapi/core';
import { renderRoutesHtml, renderRoutesTable } from './render/routes.js';

const require = createRequire(import.meta.url);
const pkg = require('../package.json') as { version: string };

export interface RoutesOptions {
  json?: boolean;
  html?: boolean;
  out: string;
}

export function buildProgram(): Command {
  const program = new Command();
  program
    .name('lightapi')
    .description('Lightweight backend dev toolkit for Express + Mongoose projects')
    .version(pkg.version);

  program
    .command('routes')
    .description('List every Express route, with mount paths combined and auth flagged')
    .argument('[dir]', 'directory to scan', '.')
    .option('--json', 'print routes as JSON')
    .option('--html', 'also write an HTML report')
    .option('--out <file>', 'where --html writes the report', 'routes.html')
    .action((dir: string, opts: RoutesOptions) => {
      const routes = scanRoutes(dir);

      if (opts.html) {
        const file = path.resolve(opts.out);
        fs.writeFileSync(file, renderRoutesHtml(routes), 'utf8');
        console.error(`Wrote ${file}`);
      }
      console.log(opts.json ? JSON.stringify(routes, null, 2) : renderRoutesTable(routes));
    });

  return program;
}
