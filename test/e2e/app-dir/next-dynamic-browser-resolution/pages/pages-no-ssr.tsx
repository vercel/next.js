import dynamic from 'next/dynamic'

const PackageNoSsr = dynamic(() => import('dual-impl'), { ssr: false })
const AliasNoSsr = dynamic(() => import('dual-alias'), { ssr: false })

export default function Page() {
  return (
    <>
      <PackageNoSsr />
      <AliasNoSsr />
    </>
  )
}
