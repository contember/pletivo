export function GET({ locals }: { locals: Record<string, unknown> }) {
  return new Response(JSON.stringify({ body: "ENDPOINT", seen: locals.seen }));
}
