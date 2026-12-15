import result from '../../probes/missing.probe'
import { ProbeResult } from '../probe-result'

export default function Page() {
  return <ProbeResult result={result} />
}
