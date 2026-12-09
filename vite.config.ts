import { generateIgnorePatterns } from '@totto2727/gitignore-patterns'
import applicationPreset from '@totto2727/oxlint/preset/application'
import { fatedbVite } from 'fatedb/vite'
import { defineConfig } from 'vite-plus'

const ignorePatterns = await generateIgnorePatterns(import.meta.dirname)

// oxlint-disable-next-line import/no-default-export -- Vite+ loads the module default.
export default defineConfig({
  fmt: {
    arrowParens: 'always',
    experimentalSortImports: {
      ignoreCase: true,
      newlinesBetween: true,
      order: 'asc',
    },
    experimentalSortPackageJson: true,
    ignorePatterns,
    jsxSingleQuote: true,
    printWidth: 120,
    proseWrap: 'preserve',
    semi: false,
    singleQuote: true,
  },
  lint: {
    ...applicationPreset,
    ignorePatterns,
    options: { ...applicationPreset.options, typeCheck: true },
  },
  plugins: [fatedbVite()],
  run: {
    tasks: {
      check: 'vp check',
      ci: { command: '', dependsOn: ['check', 'test'] },
      deploy: { cache: false, command: 'cf deploy' },
      dev: { cache: false, command: 'cf dev' },
      fix: 'vp check --fix',
      test: 'vp test run',
      types: { cache: false, command: 'cf workers types' },
    },
  },
})
