import { defineConfig } from 'vite'

export default defineConfig({
  build: {
    target: 'esnext',
    // NOT build/ - that's the publish root (files: ["build"]), a stray test bundle would ship
    outDir: 'build-test',
    emptyOutDir: true,
    sourcemap: true,
    minify: false,
    lib: {
      name: 'osra',
      fileName: 'test',
      entry: 'tests/browser/_run.ts',
      formats: ['es']
    }
  }
})
