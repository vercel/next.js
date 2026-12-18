import { readFileSync } from 'fs'
import { join } from 'path'

export function expectTurbopackTailwindSetup(cwd: string, projectName: string) {
  const projectRoot = join(cwd, projectName)
  const pkg = require(join(projectRoot, 'package.json'))
  expect(pkg.devDependencies).toMatchObject({
    '@tailwindcss/turbopack': '4.3.3',
    tailwindcss: '4.3.3',
  })
  expect(pkg.devDependencies).not.toHaveProperty('@tailwindcss/postcss')
  expect(readFileSync(join(projectRoot, 'next.config.ts'), 'utf8')).toContain(
    'loaders: ["@tailwindcss/turbopack"]'
  )
}
