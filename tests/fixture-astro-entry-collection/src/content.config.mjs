import { defineCollection, reference, z } from "astro:content";
import { glob } from "astro/loaders";

export const collections = {
  posts: defineCollection({
    loader: glob({ base: "./src/data/posts", pattern: "*.md" }),
    schema: z.object({ title: z.string(), author: reference("authors") }),
  }),
  authors: defineCollection({
    loader: glob({ base: "./src/data/authors", pattern: "*.{json,yml}" }),
    schema: z.object({ name: z.string() }),
  }),
  inline: defineCollection({
    loader: async () => [{ id: "one", collection: "own field" }],
    schema: z.object({ collection: z.string() }),
  }),
};
