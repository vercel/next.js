import result from '../../probes/resolve.probe'
import { ProbeResult } from '../probe-result'

export default function Page() {
  return <ProbeResult result={result} />
}
