Fix the always-throwing validation call chain in `app/checkout/page.tsx` so `formatDiscountCode()` is not called with an empty string that guarantees a throw on every render.

Finish with a production build.
