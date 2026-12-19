import result from '../../probes/warning.probe'
import { ProbeResult } from '../probe-result'

export default function Page() {
  return <ProbeResult result={result} />
}
