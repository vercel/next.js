import fs from 'fs'
import path from 'path'
import type { NextApiRequest, NextApiResponse } from 'next'

export default function handler(_req: NextApiRequest, res: NextApiResponse) {
  // Only known at runtime, so every JSON file in the project is traced.
  const file = path.join(process.cwd(), `${process.env.DATA_FILE_NAME}.json`)
  res.send(fs.readFileSync(file, 'utf8'))
}
