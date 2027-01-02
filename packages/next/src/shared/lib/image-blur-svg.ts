/**
 * A shared function, used on both client and server, to generate a SVG blur placeholder.
 */
export function getImageBlurSvg({
  widthInt,
  heightInt,
  blurWidth,
  blurHeight,
  blurDataURL,
  objectFit,
}: {
  widthInt?: number
  heightInt?: number
  blurWidth?: number
  blurHeight?: number
  blurDataURL: string
  objectFit?: string
}): string {
  const std = 20
  const svgWidth = blurWidth ? blurWidth * 40 : widthInt
  const svgHeight = blurHeight ? blurHeight * 40 : heightInt

  const viewBox =
    svgWidth && svgHeight ? `viewBox='0 0 ${svgWidth} ${svgHeight}'` : ''
  const preserveAspectRatio = viewBox
    ? 'none'
    : objectFit === 'contain'
      ? 'xMidYMid'
      : objectFit === 'cover'
        ? 'xMidYMid slice'
        : 'none'

  // A blur fades out at the edges, unless there is something next to them. Mirrored copies of the
  // image are much cheaper than a second blur. Without `userSpaceOnUse`, Firefox paints nothing
  // if there is no viewBox.
  return `%3Csvg xmlns='http://www.w3.org/2000/svg' ${viewBox}%3E%3Cfilter id='b' filterUnits='userSpaceOnUse' x='-10%25' y='-10%25' width='120%25' height='120%25' color-interpolation-filters='sRGB'%3E%3CfeGaussianBlur stdDeviation='${std}'/%3E%3C/filter%3E%3Cg filter='url(%23b)'%3E%3Cg id='r'%3E%3Csvg id='i'%3E%3Cimage width='100%25' height='100%25' preserveAspectRatio='${preserveAspectRatio}' href='${blurDataURL}'/%3E%3C/svg%3E%3Cuse href='%23i' style='transform:scaleX(-1)'/%3E%3Cuse href='%23i' style='transform:scaleX(-1);transform-origin:100%25'/%3E%3C/g%3E%3Cuse href='%23r' style='transform:scaleY(-1)'/%3E%3Cuse href='%23r' style='transform:scaleY(-1);transform-origin:0 100%25'/%3E%3C/g%3E%3C/svg%3E`
}
