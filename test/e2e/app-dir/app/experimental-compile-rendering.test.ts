import { isNextStart } from 'e2e-utils'
import { runAppDirTests } from '../app-basic-test-suite'

process.env.NEXT_EXPERIMENTAL_COMPILE = '1'

if (isNextStart) {
  runAppDirTests('rendering')
} else {
  it('should skip', () => {})
}
