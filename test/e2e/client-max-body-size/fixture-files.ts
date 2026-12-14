import { FileRef } from 'e2e-utils'
import { join } from 'path'

export const fixtureFiles = {
  app: new FileRef(join(__dirname, 'app')),
  'middleware.ts': new FileRef(join(__dirname, 'middleware.ts')),
}
