import { scopedFile } from '@my-scope/my-scoped-pkg'

export default function handler(req, res) {
  res.json({ scopedFile })
}
