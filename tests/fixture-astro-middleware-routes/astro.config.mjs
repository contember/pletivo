import { defineConfig } from "astro/config";

export default defineConfig({
  redirects: {
    "/old": "/target",
    "/away": "https://example.com/",
  },
});
