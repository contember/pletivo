// A TypeScript module: type arguments on the call, and a mention in a comment that is not a call:
// import.meta.glob("./nowhere/*.ts")
export const values = import.meta.glob<number>("../data/*.ts", { eager: true, import: "default" });
export const names = Object.keys(import.meta.glob(["/src/data/*.ts", "!/src/data/two.ts"]));
// An arrow function whose body is the call: the expansion must stay an expression.
export const load = () => import.meta.glob("../data/*.ts", { eager: true, import: "default" });
