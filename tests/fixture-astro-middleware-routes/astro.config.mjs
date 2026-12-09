import { defineConfig } from "astro/config";

export default defineConfig({
  integrations: [
    {
      name: "inject-feed",
      hooks: {
        "astro:config:setup": ({ injectRoute }) => injectRoute({ pattern: "/feed.json", entrypoint: "./src/injected/feed.json.ts" }),
      },
    },
  ],
  redirects: {
    "/old": "/target",
    "/away": "https://example.com/",
  },
});
