/** @type {import('next').NextConfig} */
module.exports = {
  // Implicitly cached fetches of a page are only prerendered without it.
  cacheComponents: false,
}
