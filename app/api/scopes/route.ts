import { getScopeReport } from "@/lib/db/queries";
import { scopeServerProfile } from "@/lib/mcp/protocol";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return Response.json({ server: scopeServerProfile(), ...await getScopeReport() });
}
