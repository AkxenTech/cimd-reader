// Step-up authorization regression (MCP authorization 2026-07-28).
// Uses a temporary database and in-process route handlers; never touches Turso.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = "http://localhost:3000";
const callback = "http://127.0.0.1:8765/callback";
const LEGACY = "2025-11-25";
const MODERN = "2026-07-28";

function challengeParams(header: string | null) {
  assert.ok(header, "WWW-Authenticate header is present");
  assert.match(header, /^Bearer /);
  return Object.fromEntries([...header.matchAll(/(\w+)="([^"]*)"/g)].map(match => [match[1], match[2]]));
}

async function main() {
  const directory = mkdtempSync(join(tmpdir(), "scope-regression-"));
  process.env.TURSO_DATABASE_URL = `file:${join(directory, "scopes.db")}`;
  delete process.env.TURSO_AUTH_TOKEN;
  process.env.NEXT_PUBLIC_BASE_URL = base;
  const migrate = () => execFileSync(process.execPath, ["--import", "tsx", "scripts/migrate.ts"], { env: process.env, stdio: "pipe" });
  migrate();
  migrate(); // Migration 0007 must be replayable.

  const { client, db } = await import("../lib/db");
  try {
    const { POST: register } = await import("../app/register/route");
    const { GET: authorize } = await import("../app/authorize/route");
    const { POST: token } = await import("../app/token/route");
    const { POST: mcp } = await import("../app/mcp/route");
    const { GET: protectedResource } = await import("../app/.well-known/oauth-protected-resource/[...resource]/route");
    const { GET: asMetadata } = await import("../app/.well-known/oauth-authorization-server/route");
    const { GET: scopesApi } = await import("../app/api/scopes/route");
    const { getClientDetail } = await import("../lib/db/queries");
    const { getProtocolObservations } = await import("../lib/mcp/observations");
    const { diagnosticConnections, scopeChallenges } = await import("../lib/db/schema");
    const { buildScopeFlows } = await import("../lib/oauth/scope-challenges");
    const scopes = await import("../lib/oauth/scopes");
    const { eq } = await import("drizzle-orm");
    const { createHash } = await import("node:crypto");

    // ---- Pure scope rules -------------------------------------------------
    assert.deepEqual(scopes.grantScopes(null), ["cimd:read"], "absent scope gets the baseline default");
    assert.deepEqual(scopes.grantScopes("cimd:stepup cimd:read"), ["cimd:read", "cimd:stepup"]);
    assert.deepEqual(scopes.grantScopes("cimd:stepup"), ["cimd:stepup"], "a narrower request is granted as requested");
    assert.deepEqual(scopes.grantScopes("openid profile"), ["cimd:read"], "unknown-only requests fall back to the baseline");
    assert.deepEqual(scopes.heldScopes(null), ["cimd:read"], "tokens issued before scopes were stored hold cimd:read");
    assert.deepEqual(scopes.missingScopes(["cimd:read", "cimd:stepup"], []), ["cimd:read", "cimd:stepup"], "all missing scopes in one challenge");
    assert.deepEqual(scopes.missingScopes(["cimd:read", "cimd:stepup"], ["cimd:read"]), ["cimd:stepup"], "held scopes are not repeated");
    const grade = (previouslyRequested: string[], challenged: string[], requested: string[]) =>
      scopes.gradeStepUp({ previouslyRequested, challenged, requested }).verdict;
    assert.equal(grade(["cimd:read"], ["cimd:stepup"], ["cimd:read", "cimd:stepup"]), "union");
    assert.equal(grade(["cimd:read"], ["cimd:stepup"], ["cimd:stepup"]), "dropped_previous_scope");
    assert.equal(grade(["cimd:read"], ["cimd:stepup"], ["cimd:read"]), "missing_challenged_scope");
    assert.equal(grade(["cimd:read"], ["cimd:stepup"], []), "no_scope_requested");
    assert.equal(grade(["cimd:read"], ["cimd:stepup"], ["cimd:read", "cimd:stepup", "openid"]), "union_with_extras");
    assert.equal(grade([], ["cimd:stepup"], ["cimd:stepup"]), "union", "union with an empty previous request is the challenge itself");
    assert.equal(scopes.gradeStepUp({ previouslyRequested: [], challenged: ["cimd:stepup"], requested: ["cimd:read", "cimd:stepup"], held: ["cimd:read"] }).verdict, "union", "keeping a held default scope is not an extra");
    assert.equal(grade([], ["cimd:stepup"], ["cimd:read", "cimd:stepup"]), "union_with_extras", "without held context the default scope is an extra");
    assert.equal(scopes.gradeInitialScope("cimd:read").verdict, "least_privilege");
    assert.equal(scopes.gradeInitialScope(null).verdict, "scope_omitted");
    assert.equal(scopes.gradeInitialScope("cimd:read cimd:stepup").verdict, "over_requested");
    assert.equal(scopes.gradeInitialScope("cimd:read openid").verdict, "unknown_scopes");

    // ---- Server least privilege -------------------------------------------
    const prm = await (await protectedResource(new Request(`${base}/.well-known/oauth-protected-resource/mcp`) as never)).json();
    assert.deepEqual(prm.scopes_supported, ["cimd:read"], "protected resource advertises only the minimal scope");
    const asm = await (await asMetadata(new Request(`${base}/.well-known/oauth-authorization-server`) as never)).json();
    assert.deepEqual(asm.scopes_supported, ["cimd:read", "cimd:stepup"], "authorization server lists every scope it can issue");
    const unauthenticated = await mcp(new Request(`${base}/mcp`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
    }) as never);
    assert.equal(unauthenticated.status, 401);
    const initialChallenge = challengeParams(unauthenticated.headers.get("www-authenticate"));
    assert.equal(initialChallenge.scope, "cimd:read", "401 challenge names only the minimal scope");
    assert.equal(initialChallenge.resource_metadata, `${base}/.well-known/oauth-protected-resource/mcp`);
    assert.equal(initialChallenge.error, undefined, "a missing token is not an insufficient_scope error");

    // ---- Client helpers ----------------------------------------------------
    const registerClient = async (name: string) => {
      const response = await register(new Request(`${base}/register`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_name: name, redirect_uris: [callback], token_endpoint_auth_method: "none" })
      }) as never);
      return (await response.json()).client_id as string;
    };
    const authorizeAndExchange = async (clientId: string, scope: string | null) => {
      const query = new URLSearchParams({
        client_id: clientId, redirect_uri: callback, response_type: "code", state: "s",
        code_challenge: "challenge", code_challenge_method: "S256", resource: `${base}/mcp`
      });
      if (scope !== null) query.set("scope", scope);
      const redirect = await authorize(new Request(`${base}/authorize?${query}`) as never);
      assert.equal(redirect.status, 302);
      const location = new URL(redirect.headers.get("location")!);
      const exchange = await token(new Request(`${base}/token`, {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code", code: location.searchParams.get("code")!, client_id: clientId,
          redirect_uri: callback, code_verifier: "verifier", resource: `${base}/mcp`
        }).toString()
      }) as never);
      assert.equal(exchange.status, 200);
      return await exchange.json() as { access_token: string; scope: string; session_id: string };
    };
    let rpcId = 100;
    const call = async (accessToken: string, method: string, toolName?: string, protocol = LEGACY, clientName = "Scope Test Client") => {
      const params: Record<string, unknown> = toolName ? { name: toolName, arguments: {} } : {};
      const headers: Record<string, string> = {
        "content-type": "application/json", authorization: `Bearer ${accessToken}`, "mcp-protocol-version": protocol
      };
      if (protocol === MODERN) {
        params._meta = {
          "io.modelcontextprotocol/protocolVersion": MODERN,
          "io.modelcontextprotocol/clientInfo": { name: clientName, version: "1.0.0" }
        };
        headers["mcp-method"] = method;
        if (toolName) headers["mcp-name"] = toolName;
      }
      const response = await mcp(new Request(`${base}/mcp`, {
        method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params })
      }) as never);
      return { response, payload: await response.json() };
    };
    const expectChallenge = (result: Awaited<ReturnType<typeof call>>, scope: string) => {
      assert.equal(result.response.status, 403, JSON.stringify(result.payload));
      const params = challengeParams(result.response.headers.get("www-authenticate"));
      assert.equal(params.error, "insufficient_scope");
      assert.equal(params.scope, scope);
      assert.equal(params.resource_metadata, `${base}/.well-known/oauth-protected-resource/mcp`);
      assert.ok(params.error_description);
      assert.equal(result.payload.error.code, -32003);
    };
    const flowsFor = async (clientId: string) => {
      const { oauthIdentityId } = await import("../lib/clients/identity");
      const identityId = oauthIdentityId(base, clientId);
      return buildScopeFlows(await db.select().from(scopeChallenges).where(eq(scopeChallenges.identityId, identityId)));
    };

    // ---- 1. Compliant client: least privilege, union step-up, retry ---------
    const compliant = await registerClient("Compliant Client");
    const first = await authorizeAndExchange(compliant, "cimd:read");
    assert.equal(first.scope, "cimd:read", "token response returns the granted scope");
    assert.equal((await call(first.access_token, "tools/list")).response.status, 200);
    const listed = (await call(first.access_token, "tools/list")).payload.result.tools.map((tool: { name: string }) => tool.name);
    assert.ok(listed.includes("cimd_stepup_probe"), "the probe tool is advertised to baseline tokens");
    expectChallenge(await call(first.access_token, "tools/call", "cimd_stepup_probe", MODERN), "cimd:stepup");
    let [flow] = await flowsFor(compliant);
    assert.equal(flow.status, "awaiting_reauthorization");
    const stepped = await authorizeAndExchange(compliant, "cimd:read cimd:stepup");
    assert.equal(stepped.scope, "cimd:read cimd:stepup");
    [flow] = await flowsFor(compliant);
    assert.equal(flow.status, "awaiting_retry");
    assert.equal(flow.challenges[0].verdict, "union");
    const probe = await call(stepped.access_token, "tools/call", "cimd_stepup_probe", MODERN);
    assert.equal(probe.response.status, 200, JSON.stringify(probe.payload));
    assert.deepEqual(probe.payload.result.structuredContent.heldScopes, ["cimd:read", "cimd:stepup"]);
    assert.deepEqual(probe.payload.result.structuredContent.stepUp.verdicts, ["union"]);
    assert.equal((await call(stepped.access_token, "tools/list")).response.status, 200, "union kept cimd:read");
    [flow] = await flowsFor(compliant);
    assert.equal(flow.status, "compliant");
    assert.deepEqual(flow.findings, []);
    assert.equal(flow.reauthorizationCount, 1);

    // ---- 2. Client that drops its previous scopes --------------------------
    const dropper = await registerClient("Dropping Client");
    const dropFirst = await authorizeAndExchange(dropper, "cimd:read");
    expectChallenge(await call(dropFirst.access_token, "tools/call", "cimd_stepup_probe"), "cimd:stepup");
    const dropped = await authorizeAndExchange(dropper, "cimd:stepup");
    assert.equal(dropped.scope, "cimd:stepup", "the narrower request is granted literally");
    // The new token lost cimd:read: the probe now challenges only the missing scope.
    expectChallenge(await call(dropped.access_token, "tools/call", "cimd_stepup_probe"), "cimd:read");
    expectChallenge(await call(dropped.access_token, "tools/list"), "cimd:read");
    const dropFlows = await flowsFor(dropper);
    const dropProbe = dropFlows.find(row => row.operation === "tools/call:cimd_stepup_probe")!;
    assert.equal(dropProbe.status, "non_compliant");
    assert.ok(dropProbe.challenges.some(row => row.verdict === "dropped_previous_scope"));
    assert.ok(dropProbe.findings.some(finding => finding.includes("dropped previously requested scopes")));
    assert.equal(dropProbe.challenges[0].previouslyRequestedScope, "cimd:stepup", "previously requested set follows the latest token");

    // ---- 3. Client that ignores the challenged scope -----------------------
    const ignorer = await registerClient("Ignoring Client");
    const ignoreFirst = await authorizeAndExchange(ignorer, "cimd:read");
    expectChallenge(await call(ignoreFirst.access_token, "tools/call", "cimd_stepup_probe"), "cimd:stepup");
    const ignored = await authorizeAndExchange(ignorer, "cimd:read");
    expectChallenge(await call(ignored.access_token, "tools/call", "cimd_stepup_probe"), "cimd:stepup");
    const [ignoreFlow] = await flowsFor(ignorer);
    assert.equal(ignoreFlow.status, "non_compliant");
    assert.ok(ignoreFlow.challenges.some(row => row.verdict === "missing_challenged_scope"));

    // ---- 4. Retry loop with the same challenged token ----------------------
    const looper = await registerClient("Looping Client");
    const loopToken = await authorizeAndExchange(looper, "cimd:read");
    for (let attempt = 0; attempt < 4; attempt += 1) {
      expectChallenge(await call(loopToken.access_token, "tools/call", "cimd_stepup_probe"), "cimd:stepup");
    }
    const [loopFlow] = await flowsFor(looper);
    assert.equal(loopFlow.maxSameTokenRetries, 3);
    assert.equal(loopFlow.status, "non_compliant");
    assert.ok(loopFlow.findings.some(finding => finding.startsWith("Retried 3 times")));

    // ---- 5. Initial request findings ---------------------------------------
    const greedy = await registerClient("Over-requesting Client");
    const greedyToken = await authorizeAndExchange(greedy, "cimd:read cimd:stepup");
    assert.equal((await call(greedyToken.access_token, "tools/call", "cimd_stepup_probe")).response.status, 200, "no challenge when already granted");
    assert.equal((await flowsFor(greedy)).length, 0);
    const omitted = await registerClient("Omitting Client");
    assert.equal((await authorizeAndExchange(omitted, null)).scope, "cimd:read", "absent scope receives the baseline");
    const report = await (await scopesApi()).json();
    assert.equal(report.server.leastPrivilege, true);
    const initialFor = (clientId: string) => report.initialRequests.filter((row: { clientId: string }) => row.clientId === clientId);
    assert.deepEqual(initialFor(greedy).map((row: { verdict: string }) => row.verdict), ["over_requested"]);
    assert.deepEqual(initialFor(omitted).map((row: { verdict: string }) => row.verdict), ["scope_omitted"]);
    assert.deepEqual(initialFor(compliant).map((row: { verdict: string }) => row.verdict), ["least_privilege"],
      "the step-up re-authorization is not reported as an initial request");
    assert.ok(report.flows.some((row: { status: string; client: { name: string } }) => row.status === "compliant" && row.client.name === "Compliant Client"));

    // ---- 6. Legacy shared token and pre-migration tokens -------------------
    expectChallenge(await call("test-access-token", "tools/call", "cimd_stepup_probe"), "cimd:stepup");
    assert.equal((await call("test-access-token", "tools/list")).response.status, 200, "shared token keeps cimd:read");
    const legacyFlow = (await (await scopesApi()).json()).flows.find((row: { identityId: string | null }) => row.identityId === null);
    assert.equal(legacyFlow.status, "uncorrelated");
    const preMigrationToken = "diagnostic-pre-migration";
    await db.insert(diagnosticConnections).values({
      tokenHash: createHash("sha256").update(preMigrationToken).digest("hex"), identityId: null, sessionId: "old",
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    });
    assert.equal((await call(preMigrationToken, "tools/list")).response.status, 200, "tokens without stored scopes hold cimd:read");
    expectChallenge(await call(preMigrationToken, "tools/call", "cimd_stepup_probe"), "cimd:stepup");

    // ---- 7. Protocol history treats a scope challenge as an accepted version
    const scopeObservation = (await getProtocolObservations()).find(row => row.errorCode === -32003 && row.requestedVersion === MODERN);
    assert.ok(scopeObservation, "403 challenges are recorded in protocol history");
    assert.equal(scopeObservation.protocolStatus, "accepted");
    assert.equal(scopeObservation.requestStatus, "insufficient_scope");

    // ---- 8. Episodes: a later challenge after success starts a new flow ---
    const repeat = await authorizeAndExchange(compliant, "cimd:read");
    expectChallenge(await call(repeat.access_token, "tools/call", "cimd_stepup_probe"), "cimd:stepup");
    const episodes = (await flowsFor(compliant)).filter(row => row.operation === "tools/call:cimd_stepup_probe");
    assert.equal(episodes.length, 2, "a resolved episode is not merged with a new challenge");
    assert.equal(episodes[0].status, "awaiting_reauthorization");
    assert.equal(episodes[1].status, "compliant");

    // ---- 9. Client detail page data ----------------------------------------
    const { oauthIdentityId } = await import("../lib/clients/identity");
    const detail = await getClientDetail(`identity-${oauthIdentityId(base, compliant)}`);
    assert.ok(detail, "completed client has a detail entry");
    assert.equal(detail.scopeFlows.length, 2);

    console.log("Scope step-up regression passed.");
  } finally {
    client.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
