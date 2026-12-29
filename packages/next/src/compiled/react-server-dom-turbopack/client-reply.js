'use strict';
if (process.env.NODE_ENV === 'production') {
  module.exports = require('./esm/client-reply.browser.production.mjs');
} else {
  module.exports = require('./client.browser.js');
}
