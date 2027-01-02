import { subFile } from '@my-scope/my-scoped-pkg/sub'
import { entry } from 'my-module-pkg'

export async function GET() {
  return Response.json({ subFile, entry })
}
