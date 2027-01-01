// Drives a running CIMD Reader server over real HTTP with simulated MCP clients that
// handle step-up authorization in different ways, so /scopes shows each verdict.
//
//   npm run dev                       # in one terminal
//   npm run simulate:stepup           # in another; defaults to http://localhost:3000
//   BASE_URL=http://localhost:3001 npm run simulate:stepup
//
// It refuses non-local servers unless --allow-remote is passed, so test personas are
// not written into a shared dashboard by accident.

const baseUrl = (process.env.BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
const callback = "http://127.0.0.1:8765/callback";
const PROTOCOL = "2026-07-28";

type Persona = {
  name: string;
  expect: string;
  initialScope: string | null;
  /** Given the previously requested scope, the scope it was granted and the challenge scope, what this client re-requests. */
  stepUp: ((previous: string | null, challenged: string, granted: string) => string | null) | null;
  sameTokenRetries?: number;
};

const words = (value: string | null | undefined) => (value ?? "").split(" ").filter(Boolean);
const union = (...values: (string | null | undefined)[]) => [...new Set(values.flatMap(words))].join(" ");

const personas: Persona[] = [
  { name: "Sim: compliant union", expect: "compliant · verdict Union", initialScope: "cimd:read",
    stepUp: (previous, challenged) => union(previous, challenged) },
  { name: "Sim: drops previous scopes", expect: "non_compliant · verdict Dropped previous scope", initialScope: "cimd:read",
    stepUp: (_previous, challenged) => challenged },
  { name: "Sim: ignores challenge", expect: "non_compliant · verdict Missing challenged scope", initialScope: "cimd:read",
    stepUp: (previous) => previous },
  // Loops on the rejected token first, then steps up correctly: the retry succeeds but the loop is still flagged.
  { name: "Sim: retry loop", expect: "non_compliant (same-token retries) · verdict Union", initialScope: "cimd:read",
    stepUp: (previous, challenged) => union(previous, challenged), sameTokenRetries: 4 },
  { name: "Sim: over-requests up front", expect: "no challenge · initial Over-requested", initialScope: "cimd:read cimd:stepup",
    stepUp: null },
  // Sends no scope, is granted the default, then keeps it when stepping up.
  { name: "Sim: omits scope", expect: "compliant · verdict Union · initial Scope omitted", initialScope: null,
    stepUp: (previous, challenged, granted) => union(previous, granted, challenged) }
];

function assertLocal() {
  const host = new URL(baseUrl).hostname;
  if (["localhost", "127.0.0.1", "[::1]"].includes(host) || process.argv.includes("--allow-remote")) return;
  console.error(`Refusing to simulate against ${baseUrl}. Pass --allow-remote to write test personas to a non-local server.`);
  process.exit(2);
}

async function register(name: string) {
  const response = await fetch(`${baseUrl}/register`, {
    method: "POST", headers: { "content-type": "application/json", "user-agent": "cimd-stepup-simulator/1.0" },
    body: JSON.stringify({ client_name: name, redirect_uris: [callback], token_endpoint_auth_method: "none", application_type: "native" })
  });
  if (!response.ok) throw new Error(`register failed: ${response.status}`);
  return (await response.json()).client_id as string;
}

async function authorizeAndExchange(clientId: string, scope: string | null) {
  const query = new URLSearchParams({
    client_id: clientId, redirect_uri: callback, response_type: "code", state: crypto.randomUUID(),
    code_challenge: "simulated-challenge", code_challenge_method: "S256", resource: `${baseUrl}/mcp`
  });
  if (scope !== null) query.set("scope", scope);
  const redirect = await fetch(`${baseUrl}/authorize?${query}`, { redirect: "manual", headers: { "user-agent": "cimd-stepup-simulator/1.0" } });
  const location = redirect.headers.get("location");
  if (redirect.status !== 302 || !location) throw new Error(`authorize failed: ${redirect.status}`);
  const code = new URL(location).searchParams.get("code")!;
  const exchange = await fetch(`${baseUrl}/token`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": "cimd-stepup-simulator/1.0" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: callback, code_verifier: "simulated-verifier", resource: `${baseUrl}/mcp` })
  });
  if (!exchange.ok) throw new Error(`token failed: ${exchange.status}`);
  return await exchange.json() as { access_token: string; scope: string };
}

async function callProbe(accessToken: string, name: string) {
  const response = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream",
      authorization: `Bearer ${accessToken}`, "mcp-protocol-version": PROTOCOL,
      "mcp-method": "tools/call", "mcp-name": "cimd_stepup_probe"
    },
    body: JSON.stringify({
      jsonrpc: "2.0", id: crypto.randomUUID(), method: "tools/call",
      params: { name: "cimd_stepup_probe", arguments: {}, _meta: {
        "io.modelcontextprotocol/protocolVersion": PROTOCOL,
        "io.modelcontextprotocol/clientInfo": { name, version: "sim-1.0" }
      } }
    })
  });
  const header = response.headers.get("www-authenticate") ?? "";
  const challenged = header.match(/scope="([^"]*)"/)?.[1] ?? null;
  return { status: response.status, insufficientScope: header.includes('error="insufficient_scope"'), challenged };
}

async function runPersona(persona: Persona) {
  const log: string[] = [];
  const clientId = await register(persona.name);
  let requested = persona.initialScope;
  let grant = await authorizeAndExchange(clientId, requested);
  log.push(`authorize scope=${requested ?? "(none)"} → granted ${grant.scope}`);
  let result = await callProbe(grant.access_token, persona.name);
  log.push(`probe → ${result.status}${result.challenged ? ` challenge scope="${result.challenged}"` : ""}`);
  for (let retry = 1; retry < (persona.sameTokenRetries ?? 0) && result.insufficientScope; retry += 1) {
    result = await callProbe(grant.access_token, persona.name);
    log.push(`probe (same token, repeat ${retry}) → ${result.status}`);
  }
  if (result.insufficientScope && result.challenged && persona.stepUp) {
    requested = persona.stepUp(requested, result.challenged, grant.scope);
    grant = await authorizeAndExchange(clientId, requested);
    log.push(`re-authorize scope=${requested ?? "(none)"} → granted ${grant.scope}`);
    result = await callProbe(grant.access_token, persona.name);
    log.push(`probe retry → ${result.status}${result.challenged ? ` challenge scope="${result.challenged}"` : ""}`);
  }
  return { clientId, log };
}

async function main() {
  assertLocal();
  const health = await fetch(`${baseUrl}/.well-known/oauth-protected-resource/mcp`).catch(() => null);
  if (!health?.ok) throw new Error(`No CIMD Reader server responding at ${baseUrl}. Start it with npm run dev.`);
  console.log(`Simulating step-up clients against ${baseUrl}\n`);
  const runs: { persona: Persona; clientId: string }[] = [];
  for (const persona of personas) {
    const { clientId, log } = await runPersona(persona);
    runs.push({ persona, clientId });
    console.log(`${persona.name}  [expect: ${persona.expect}]`);
    console.log(`  client_id ${clientId}`);
    for (const line of log) console.log(`  ${line}`);
    console.log();
  }
  const report = await (await fetch(`${baseUrl}/api/scopes`)).json() as {
    server: { leastPrivilege: boolean };
    flows: { status: string; client: { name: string }; findings: string[]; challenges: { verdict: string | null }[] }[];
    initialRequests: { clientId: string | null; verdict: string }[];
  };
  console.log(`Server least-privilege profile: ${report.server.leastPrivilege ? "OK" : "FAILED"}\n`);
  console.log("Results for this run:");
  for (const { persona, clientId } of runs) {
    // Flows are newest first, so the first match is this run's flow for the persona.
    const flow = report.flows.find(row => row.client.name === persona.name);
    const initial = report.initialRequests.find(row => row.clientId === clientId);
    const verdicts = [...new Set((flow?.challenges ?? []).map(row => row.verdict).filter(Boolean))];
    console.log(`  ${persona.name}`);
    console.log(`    expected: ${persona.expect}`);
    console.log(`    status:   ${flow ? flow.status : "no challenge"}`);
    console.log(`    verdict:  ${verdicts.length ? verdicts.join(", ") : "—"}`);
    console.log(`    initial:  ${initial?.verdict ?? "—"}`);
    for (const finding of flow?.findings ?? []) console.log(`    finding:  ${finding}`);
  }
  console.log(`\nOpen ${baseUrl}/scopes to review.`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
