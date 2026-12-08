import { defineCollection, glob } from "../../../../packages/pletivo/src/content/collection";

// A collection with a loader: without legacy.collections, Astro then auto-generates nothing.
export const collections = {
  posts: defineCollection({ loader: glob({ pattern: "*.md", base: "src/posts" }) }),
};
