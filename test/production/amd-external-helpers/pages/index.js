import { useEffect, useState } from 'react'
import amd from '../lib/amd'

export default function Page() {
  const [result, setResult] = useState('pending')

  useEffect(() => {
    setResult(amd.typeOf({}))
  }, [])

  return <p id="result">{result}</p>
}
