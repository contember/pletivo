import { fileURLToPath } from "node:url";
import { defineConfig } from "astro/config";

export default defineConfig({
  integrations: [
    {
      name: "trail-middleware",
      hooks: {
        "astro:config:setup": ({ addMiddleware }) => {
          // Registered post first: the order runs pre, then src/middleware, then post.
          addMiddleware({ entrypoint: fileURLToPath(new URL("./src/lib/post.mjs", import.meta.url)), order: "post" });
          addMiddleware({ entrypoint: new URL("./src/lib/pre.mjs", import.meta.url), order: "pre" });
        },
      },
    },
  ],
});
