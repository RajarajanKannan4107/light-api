import { defineConfig } from 'tsup';

export default defineConfig({
  entry: { bin: 'src/bin.ts', index: 'src/index.ts' },
  format: ['esm'],
  dts: { entry: { index: 'src/index.ts' } },
  clean: true,
  target: 'node18',
  // @lightapi/core is private: inline it so the published tarball is self-contained.
  noExternal: ['@lightapi/core'],
});
