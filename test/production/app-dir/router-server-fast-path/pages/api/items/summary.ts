import type { NextApiRequest, NextApiResponse } from 'next'

export default function summary(req: NextApiRequest, res: NextApiResponse) {
  res.json({ summary: req.query.q })
}
