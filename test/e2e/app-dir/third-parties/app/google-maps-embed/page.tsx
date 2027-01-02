import { GoogleMapsEmbed } from '@next/third-parties/google'

const Page = () => {
  return (
    <div className="container">
      <h1>Google Maps Embed</h1>
      <GoogleMapsEmbed
        apiKey="XYZ"
        height={200}
        width="100%"
        mode="place"
        id="maps-embed"
        q="Brooklyn+Bridge,New+York,NY"
      />
      <GoogleMapsEmbed
        apiKey="XYZ"
        mode="directions"
        id="maps-directions"
        origin="Brooklyn Bridge & Park"
        destination="Café + Bakery #2"
        language="fr"
      />
    </div>
  )
}

export default Page
