export function getServerSideProps({ locale }: { locale: string }) {
  return { props: { locale } }
}

export default function Page({ locale }: { locale: string }) {
  return <p>{`i18n gssp page ${locale}`}</p>
}
