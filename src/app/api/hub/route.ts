import { feedAllowed, hubSummary } from "@/lib/hub-feed";

export const dynamic = "force-dynamic";

/** Read-only status for the owner's Business Hub. Anyone else gets a 404. */
export async function GET(req: Request) {
  if (!(await feedAllowed(req.headers.get("x-hub-ts"), req.headers.get("x-hub-sig")))) {
    return Response.json({ error: "Not found." }, { status: 404 });
  }
  const summary = await hubSummary();
  if (!summary) return Response.json({ error: "Set HUB_ORG in Render to the HOA's short name." }, { status: 409 });
  return Response.json(summary, { headers: { "Cache-Control": "no-store" } });
}
