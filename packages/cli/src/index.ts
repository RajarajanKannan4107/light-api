import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { Command } from 'commander';
import YAML from 'yaml';
import { generateOpenApi, scanRoutesDetailed } from '@lightapi/core';
import { parseDelay, parseErrorRate, parsePort, runMock } from './mock/command.js';
import type { MockCliOptions } from './mock/command.js';
import { renderRoutesHtml, renderRoutesTable } from './render/routes.js';

const require = createRequire(import.meta.url);
const pkg = require('../package.json') as { version: string };

export interface RoutesOptions {
  json?: boolean;
  html?: boolean;
  verbose?: boolean;
  out: string;
}

export interface DocsOptions {
  yaml?: boolean;
  out?: string;
}

export function buildProgram(): Command {
  const program = new Command();
  program
    .name('lightapi')
    .description('Lightweight backend dev toolkit for Express + Mongoose projects')
    .version(pkg.version);

  program
    .command('routes')
    .description('List every Express or Fastify route, with mount paths combined and auth flagged')
    .argument('[dir]', 'directory to scan', '.')
    .option('--json', 'print routes as JSON')
    .option('--html', 'also write an HTML report')
    .option('--verbose', 'show all middleware (including global) on every row')
    .option('--out <file>', 'where --html writes the report', 'routes.html')
    .action((dir: string, opts: RoutesOptions) => {
      const { routes, globalMiddleware } = scanRoutesDetailed(dir);

      if (opts.html) {
        const file = path.resolve(opts.out);
        fs.writeFileSync(
          file,
          renderRoutesHtml(routes, { verbose: opts.verbose, globalMiddleware }),
          'utf8',
        );
        console.error(`Wrote ${file}`);
      }
      console.log(
        opts.json
          ? JSON.stringify(routes, null, 2)
          : renderRoutesTable(routes, { verbose: opts.verbose, globalMiddleware }),
      );
    });

  program
    .command('docs')
    .description('Generate an OpenAPI 3.0 specification from scanned routes')
    .argument('[dir]', 'directory to scan', '.')
    .option('--yaml', 'output YAML instead of JSON')
    .option('--out <file>', 'write the spec to a file instead of stdout')
    .action((dir: string, opts: DocsOptions) => {
      const { spec, unresolved } = generateOpenApi(dir);
      if (unresolved.length > 0) {
        console.error(`Unresolved routes omitted from OpenAPI spec (${unresolved.length}):`);
        for (const r of unresolved) {
          console.error(`  ${r.file}:${r.line}  ${r.method} ${r.path}  ${r.reason}`);
        }
      }
      const rendered = opts.yaml ? YAML.stringify(spec).trimEnd() : JSON.stringify(spec, null, 2);
      if (opts.out) {
        const file = path.resolve(opts.out);
        fs.writeFileSync(file, `${rendered}\n`, 'utf8');
        console.error(`Wrote ${file}`);
      } else {
        console.log(rendered);
      }
    });

  program
    .command('mock')
    .description('Serve every route with fake JSON generated from an OpenAPI spec')
    .argument(
      '[openapi]',
      'OpenAPI JSON or YAML file. If omitted, scan the current directory. A directory path is scanned too.',
    )
    .option('--port <port>', 'port to listen on', parsePort, 4000)
    .option('--delay <ms>', 'wait this many milliseconds before each response', parseDelay, 0)
    .option(
      '--error-rate <rate>',
      'probability from 0 to 1 of returning HTTP 500',
      parseErrorRate,
      0,
    )
    .action(async (openapi: string | undefined, opts: MockCliOptions) => {
      await runMock(openapi, opts);
    });

  return program;
}
