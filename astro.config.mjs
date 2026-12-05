import { defineConfig } from 'astro/config';
import cloudflare from '@astrojs/cloudflare';

export default defineConfig({
  output: 'server',
  adapter: cloudflare({ imageService: 'passthrough' }),
  session: false,
  site: 'https://unlisted-shop.com',
  trailingSlash: 'never',
  devToolbar: { enabled: false },
  // The storefront's script policy allows same-origin files, including small calculator modules.
  vite: {
    build: {
      assetsInlineLimit(filePath) {
        if (filePath.endsWith('.js')) return false;
      },
    },
  },
  security: { checkOrigin: true },
});
