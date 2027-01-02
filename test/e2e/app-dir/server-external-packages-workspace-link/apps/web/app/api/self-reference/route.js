// The app links `my-self-pkg` with a name that isn't in
// `serverExternalPackages`, so the package itself is bundled.
import { value } from 'my-self-alias'

export async function GET() {
  return Response.json({ value })
}
