import result from '../../probes/error.probe'
import { ProbeResult } from '../probe-result'

export default function Page() {
  return <ProbeResult result={result} />
}
