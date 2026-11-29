/**
 * The client's address. Caddy appends the address it saw to X-Forwarded-For, so the last entry is
 * the one to trust; earlier entries come from the client and can be anything.
 */
export function clientIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    const parts = forwarded.split(",").map((p) => p.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  }
  return "local";
}
