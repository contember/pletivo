export default {
  integrations: [{
    name: "adds-middleware",
    hooks: {
      "astro:config:setup"({ addMiddleware }) {
        addMiddleware({ order: "pre", entrypoint: "./src/added-middleware.ts" });
      },
    },
  }],
};
