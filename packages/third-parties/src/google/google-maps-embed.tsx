import { GoogleMapsEmbed as TPCGoogleMapEmbed } from 'third-party-capital'

import ThirdPartyScriptEmbed from '../ThirdPartyScriptEmbed'
import type { GoogleMapsEmbed as GoogleMapsEmbedTypes } from '../types/google'

export default function GoogleMapsEmbed(props: GoogleMapsEmbedTypes) {
  const { apiKey, mode, origin, destination, ...restProps } = props

  // third-party-capital resolves mode as a relative URL, but forwards
  // unrecognized parameters like origin and destination as iframe attributes.
  let mapMode: string = mode
  if (mode === 'directions' && (origin || destination)) {
    const params = new URLSearchParams()
    if (origin) params.set('origin', origin)
    if (destination) params.set('destination', destination)
    mapMode = `directions?${params}`
  }

  const formattedProps = { ...restProps, mode: mapMode, key: apiKey }
  const { html } = TPCGoogleMapEmbed(formattedProps)

  return (
    <ThirdPartyScriptEmbed
      height={formattedProps.height || null}
      width={formattedProps.width || null}
      html={html}
      dataNtpc="GoogleMapsEmbed"
    ></ThirdPartyScriptEmbed>
  )
}
