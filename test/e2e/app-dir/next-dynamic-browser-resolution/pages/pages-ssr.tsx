import dynamic from 'next/dynamic'

const PackageSsr = dynamic(() => import('dual-impl'))
const AliasSsr = dynamic(() => import('dual-alias'))

export default function Page() {
  return (
    <>
      <PackageSsr />
      <AliasSsr />
    </>
  )
}
