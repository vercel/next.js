import { version as react } from 'react'
import { version as reactDom } from 'react-dom'

export default function handler(req, res) {
  res.json({ react, reactDom })
}
