import { defineConfig } from "astro/config";

export default defineConfig({
  i18n: {
    defaultLocale: "en",
    locales: ["en", "it"],
    routing: { prefixDefaultLocale: false, fallbackType: process.env.FALLBACK_TYPE === "redirect" ? "redirect" : "rewrite" },
    fallback: { it: "en" },
  },
});
