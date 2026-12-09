import type { NextApiRequest, NextApiResponse } from 'next'

export default async function handler(
  _req: NextApiRequest,
  res: NextApiResponse
) {
  await res.revalidate('/revalidation/specific')
  res.json({ revalidated: true })
}
