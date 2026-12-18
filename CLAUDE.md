# CLAUDE.md — rules for working on lightapi

1. **Never guess.** If the scanner, spec generator or any command cannot determine
   something statically, report it as `unresolved` (`resolved: false` plus a `reason`).
   Never invent a path, method, type or schema to fill a gap.
2. **Every feature gets vitest tests and a fixture.** Fixtures live in `/fixtures`.
   Tests assert against hand-written expectations, not snapshots of the tool's own output.
3. **Run tests and build after each phase** (`npm test && npm run build`), then make a
   conventional commit (`feat:`, `fix:`, `chore:`) and print a short summary.
   If tests fail, fix them before moving on.

## Layout

- `packages/core` — analysis engine (private, bundled into the CLI)
- `packages/cli` — published as `lightapi`
- `packages/slowquery` — published as `lightapi-slowquery`
- `fixtures/` — sample Express / Mongoose projects used by tests (never linted or compiled)

## Conventions

- TypeScript `strict`, ESM, Node 18+. Keep dependencies minimal.
- Format with Prettier, lint with ESLint (`npm run lint`).
