import dynamic from 'next/dynamic'
import { runtimeOptions } from './options'

export const Browser = dynamic(() => import('catalog/component'), {
  ssr: false,
})
export const Default = dynamic(() => import('./default'))
export const Explicit = dynamic(() => import('./ssr'), { ssr: true })
export const Unknown = dynamic(() => import('./unknown'), {
  ssr: false,
  ...runtimeOptions,
})
