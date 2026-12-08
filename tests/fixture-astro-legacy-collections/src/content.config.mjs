import { defineCollection } from "astro:content";
import { glob } from "astro/loaders";

// Under legacy.collections Astro 5 reads only src/content/config.*, so this file is ignored.
export const collections = {
  posts: defineCollection({ loader: glob({ pattern: "*.md", base: "./src/posts" }) }),
};
