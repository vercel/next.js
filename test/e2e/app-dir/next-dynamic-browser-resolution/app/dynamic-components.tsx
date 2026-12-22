'use client'

import dynamic from 'next/dynamic'

const PackageNoSsr = dynamic(() => import('dual-impl'), { ssr: false })
const AliasNoSsr = dynamic(() => import('dual-alias'), { ssr: false })
const PackageSsr = dynamic(() => import('dual-impl'))
const AliasSsr = dynamic(() => import('dual-alias'))

export function NoSsr() {
  return (
    <>
      <PackageNoSsr />
      <AliasNoSsr />
    </>
  )
}

export function Ssr() {
  return (
    <>
      <PackageSsr />
      <AliasSsr />
    </>
  )
}
