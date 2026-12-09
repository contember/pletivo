// A response without a body writes no file.
export function GET() {
  return new Response(null);
}
