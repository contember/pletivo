// What `vite/client` declares for `import.meta.glob`, as much as this fixture calls.
interface ImportMeta {
  glob<T = Record<string, unknown>>(
    pattern: string | string[],
    options?: { eager?: boolean; import?: string; query?: string },
  ): Record<string, T>;
}
