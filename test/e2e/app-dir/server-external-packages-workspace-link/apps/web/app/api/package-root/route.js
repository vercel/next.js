import { aliasedFile } from 'my-bundled-pkg'
import { distFile } from 'my-dist-pkg'

export async function GET() {
  return Response.json({ aliasedFile, distFile })
}
