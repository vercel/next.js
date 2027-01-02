import dynamic from 'next/dynamic'
import './nested-outer.css'

const AsyncNestedInner = dynamic(() => import('./nested-inner'))

export default function NestedOuter() {
  return (
    <div className="nested-outer">
      <AsyncNestedInner />
    </div>
  )
}
