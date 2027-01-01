import { getClientsWithLatestSignals, getSessions } from "@/lib/db/queries";
import { db } from "@/lib/db";
import { oauthAttempts } from "@/lib/db/schema";
import { GITHUB_HANDLE, GITHUB_URL } from "@/lib/site";
import { authorizationServerMetadata } from "@/lib/oauth/base-url";
import { clientSignalFromUserAgent } from "@/lib/oauth/client-signal";
import { recordProtocolObservation } from "@/lib/mcp/observations";
import { diagnosticConnection } from "@/lib/oauth/diagnostic-connection";
import { buildScopeFlows, getScopeChallenges, recordScopeChallenge, resolveScopeChallenges } from "@/lib/oauth/scope-challenges";
import {
  BASELINE_SCOPES,
  SCOPE_STEPUP,
  STEPUP_TOOL,
  formatScope,
  heldScopes,
  missingScopes,
  operationForRequest,
  parseScope,
  requiredScopesForRequest
} from "@/lib/oauth/scopes";

export const MCP_PROTOCOL_VERSION = "2026-07-28";
export const MCP_COMPAT_PROTOCOL_VERSION = "2025-11-25";
export const MCP_LEGACY_PROTOCOL_VERSIONS = [MCP_COMPAT_PROTOCOL_VERSION, "2025-06-18", "2025-03-26"] as const;
export const MCP_SUPPORTED_PROTOCOL_VERSIONS = [MCP_PROTOCOL_VERSION, ...MCP_LEGACY_PROTOCOL_VERSIONS] as const;
export const MCP_SCOPE = BASELINE_SCOPES.join(" ");
/** JSON-RPC body code sent with HTTP 403 insufficient_scope; the WWW-Authenticate header is normative. */
export const MCP_INSUFFICIENT_SCOPE_ERROR = -32003;
export const MCP_ACCESS_TOKEN = "test-access-token";
const MCP_LEGACY_SESSION_ID = "cimd-reader-legacy-session";

type SupportedProtocolVersion = (typeof MCP_SUPPORTED_PROTOCOL_VERSIONS)[number];
type JsonRpcId = string | number | null;

type JsonRpcRequest = {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: string;
  params?: Record<string, unknown>;
};

type ClientInfo = {
  name?: unknown;
  version?: unknown;
};

const serverInfo = {
  name: "cimd-reader",
  title: "CIMD Reader",
  version: "0.1.0",
  description: "MCP OAuth diagnostics and CIMD validation dashboard"
};

const legacyServerInfo = {
  name: serverInfo.name,
  version: serverInfo.version
};

const tools = [
  {
    name: "cimd_server_info",
    title: "CIMD Server Info",
    description: "Return public dashboard, MCP endpoint, and OAuth metadata URLs for this test server.",
    inputSchema: { type: "object", additionalProperties: false }
  },
  {
    name: "cimd_clients_list",
    title: "List CIMD Clients",
    description: "List tracked MCP clients with their latest observed OAuth/CIMD status.",
    inputSchema: { type: "object", additionalProperties: false }
  },
  {
    name: "cimd_sessions_list",
    title: "List Validation Sessions",
    description: "List recent OAuth validation sessions captured by the dashboard.",
    inputSchema: { type: "object", additionalProperties: false }
  },
  {
    name: STEPUP_TOOL,
    title: "Step-Up Authorization Probe",
    description: `Tests OAuth step-up authorization. Requires the ${SCOPE_STEPUP} scope in addition to cimd:read; without it the server responds with HTTP 403 insufficient_scope. Returns the scopes held by the current token and how this client handled step-up.`,
    inputSchema: { type: "object", additionalProperties: false }
  }
];

const legacyTools = tools.map(({ name, description, inputSchema }) => ({
  name,
  description,
  inputSchema
}));

function normalizeToolName(name: string) {
  if (name === "cimd.server.info") return "cimd_server_info";
  if (name === "cimd.clients.list") return "cimd_clients_list";
  if (name === "cimd.sessions.list") return "cimd_sessions_list";
  return name;
}

export function mcpResourceUrl(baseUrl: string) {
  return `${baseUrl}/mcp`;
}

export function protectedResourceMetadataUrl(baseUrl: string) {
  return `${baseUrl}/.well-known/oauth-protected-resource/mcp`;
}

export function protectedResourceMetadata(baseUrl: string) {
  return {
    resource: mcpResourceUrl(baseUrl),
    authorization_servers: [baseUrl],
    // Least privilege: only the minimal scope set; further scopes come from step-up challenges.
    scopes_supported: [...BASELINE_SCOPES],
    bearer_methods_supported: ["header"],
    resource_documentation: baseUrl
  };
}

export function isAllowedOrigin(origin: string | null, baseUrl: string) {
  if (!origin) return true;
  return origin === baseUrl;
}

export function unauthorizedResponse(baseUrl: string, error?: string) {
  const parts = [
    error ? `error="${error}"` : null,
    `resource_metadata="${protectedResourceMetadataUrl(baseUrl)}"`,
    `scope="${MCP_SCOPE}"`
  ].filter(Boolean);

  return new Response(null, {
    status: 401,
    headers: {
      "WWW-Authenticate": `Bearer ${parts.join(", ")}`
    }
  });
}

export type BearerAuthorization = {
  held: string[];
  connection: Awaited<ReturnType<typeof diagnosticConnection>>;
};

export async function bearerAuthorization(request: Request): Promise<BearerAuthorization | null> {
  const header = request.headers.get("authorization") ?? "";
  const [scheme, token] = header.split(/\s+/, 2);
  if (scheme?.toLowerCase() !== "bearer" || !token) return null;
  // The shared legacy token holds only the baseline scope and is never linked to an identity.
  if (token === MCP_ACCESS_TOKEN) return { held: [...BASELINE_SCOPES], connection: null };
  const connection = await diagnosticConnection(request);
  return connection ? { held: heldScopes(connection.grantedScope), connection } : null;
}

export async function hasValidBearerToken(request: Request) {
  return Boolean(await bearerAuthorization(request));
}

// RFC 6750 section 3.1 and MCP authorization "Runtime Insufficient Scope Errors".
export function insufficientScopeResponse(baseUrl: string, id: JsonRpcId | undefined, challenged: readonly string[], operation: string) {
  const description = `The ${operation} operation requires scope ${formatScope(challenged)}`;
  return Response.json(jsonRpcError(id, MCP_INSUFFICIENT_SCOPE_ERROR, "Insufficient scope", {
    requiredScope: formatScope(challenged)
  }), {
    status: 403,
    headers: {
      "WWW-Authenticate": `Bearer error="insufficient_scope", scope="${formatScope(challenged)}", resource_metadata="${protectedResourceMetadataUrl(baseUrl)}", error_description="${description}"`
    }
  });
}

function jsonRpcError(id: JsonRpcId | undefined, code: number, message: string, data?: unknown) {
  return {
    jsonrpc: "2.0",
    ...(id !== undefined ? { id } : {}),
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {})
    }
  };
}

function jsonRpcResult(id: JsonRpcId, result: Record<string, unknown>, protocolVersion: SupportedProtocolVersion) {
  if (isLegacyProtocolVersion(protocolVersion)) {
    return {
      jsonrpc: "2.0",
      id,
      result
    };
  }

  return {
    jsonrpc: "2.0",
    id,
    result: {
      _meta: { "io.modelcontextprotocol/serverInfo": serverInfo },
      ...result
    }
  };
}

function resultJson(
  id: JsonRpcId,
  result: Record<string, unknown>,
  status = 200,
  protocolVersion: SupportedProtocolVersion = MCP_PROTOCOL_VERSION,
  headers?: HeadersInit
) {
  return Response.json(jsonRpcResult(id, result, protocolVersion), { status, headers });
}

function errorJson(id: JsonRpcId | undefined, code: number, message: string, status: number, data?: unknown) {
  return Response.json(jsonRpcError(id, code, message, data), { status });
}

function getRequestMeta(request: JsonRpcRequest) {
  return request.params?._meta as Record<string, unknown> | undefined;
}

function getClientInfo(request: JsonRpcRequest) {
  return request.params?.clientInfo as ClientInfo | undefined;
}

function getParamsProtocolVersion(request: JsonRpcRequest) {
  const protocolVersion = request.params?.protocolVersion;
  return typeof protocolVersion === "string" ? protocolVersion : undefined;
}

function getMetaProtocolVersion(request: JsonRpcRequest) {
  const protocolVersion = getRequestMeta(request)?.["io.modelcontextprotocol/protocolVersion"];
  return typeof protocolVersion === "string" ? protocolVersion : undefined;
}

function getRequestedProtocolVersions(httpRequest: Request, rpcRequest: JsonRpcRequest) {
  return [
    httpRequest.headers.get("mcp-protocol-version") ?? undefined,
    getParamsProtocolVersion(rpcRequest),
    getMetaProtocolVersion(rpcRequest)
  ].filter((version): version is string => typeof version === "string" && version.length > 0);
}

function isSupportedProtocolVersion(version: string) {
  return MCP_SUPPORTED_PROTOCOL_VERSIONS.includes(version as (typeof MCP_SUPPORTED_PROTOCOL_VERSIONS)[number]);
}

function isLegacyProtocolVersion(version: string): version is (typeof MCP_LEGACY_PROTOCOL_VERSIONS)[number] {
  return MCP_LEGACY_PROTOCOL_VERSIONS.includes(version as (typeof MCP_LEGACY_PROTOCOL_VERSIONS)[number]);
}

function hasLegacySession(httpRequest: Request) {
  return httpRequest.headers.get("mcp-session-id") === MCP_LEGACY_SESSION_ID;
}

function negotiatedProtocolVersion(httpRequest: Request, rpcRequest: JsonRpcRequest): SupportedProtocolVersion {
  if (rpcRequest.method === "initialize") {
    const requested = getParamsProtocolVersion(rpcRequest);
    return requested && isSupportedProtocolVersion(requested) ? requested as SupportedProtocolVersion : MCP_COMPAT_PROTOCOL_VERSION;
  }
  const requested = getRequestedProtocolVersions(httpRequest, rpcRequest);
  if (requested.length === 0 && hasLegacySession(httpRequest)) return MCP_COMPAT_PROTOCOL_VERSION;
  return (requested.find(isSupportedProtocolVersion) as SupportedProtocolVersion | undefined) ?? MCP_PROTOCOL_VERSION;
}

function sourceNameForRequest(request: JsonRpcRequest) {
  if (request.method === "tools/call" || request.method === "prompts/get") {
    return typeof request.params?.name === "string" ? request.params.name : null;
  }
  if (request.method === "resources/read") {
    return typeof request.params?.uri === "string" ? request.params.uri : null;
  }
  return null;
}

function validateRequiredHeaders(httpRequest: Request, rpcRequest: JsonRpcRequest) {
  const protocolHeader = httpRequest.headers.get("mcp-protocol-version");
  const methodHeader = httpRequest.headers.get("mcp-method");
  const nameHeader = httpRequest.headers.get("mcp-name");
  const bodyProtocol = rpcRequest.method === "initialize" ? getParamsProtocolVersion(rpcRequest) : getMetaProtocolVersion(rpcRequest);

  if (!protocolHeader) {
    if (bodyProtocol === MCP_PROTOCOL_VERSION) return "Header mismatch: MCP-Protocol-Version header is missing";
    return null;
  }
  if (protocolHeader !== MCP_PROTOCOL_VERSION) {
    return null;
  }
  if (!bodyProtocol) {
    return "Header mismatch: request protocolVersion metadata is missing";
  }
  if (bodyProtocol && bodyProtocol !== protocolHeader) {
    return `Header mismatch: MCP-Protocol-Version header value '${protocolHeader}' does not match request protocolVersion`;
  }
  if (!methodHeader) return "Header mismatch: Mcp-Method header is missing";
  if (methodHeader !== rpcRequest.method) {
    return `Header mismatch: Mcp-Method header value '${methodHeader}' does not match body method '${rpcRequest.method}'`;
  }

  const sourceName = sourceNameForRequest(rpcRequest);
  if (sourceName !== null) {
    if (!nameHeader) return "Header mismatch: Mcp-Name header is missing";
    if (nameHeader !== sourceName) {
      return `Header mismatch: Mcp-Name header value '${nameHeader}' does not match body value '${sourceName}'`;
    }
  }

  return null;
}

function validateProtocolVersion(httpRequest: Request, request: JsonRpcRequest) {
  // Legacy initialization allows a counter-offer. The client decides whether to
  // continue using the returned version; modern requests instead reject mismatches.
  if (request.method === "initialize" && getParamsProtocolVersion(request)) return null;
  const requestedVersions = getRequestedProtocolVersions(httpRequest, request);
  const unsupportedVersion = requestedVersions.find((version) => !isSupportedProtocolVersion(version));

  if (unsupportedVersion) {
    return {
      code: -32022,
      message: `Unsupported protocol version '${unsupportedVersion}'`,
      data: {
        supported: MCP_SUPPORTED_PROTOCOL_VERSIONS,
        requested: unsupportedVersion
      }
    };
  }

  if (requestedVersions.length > 0) return null;
  if (hasLegacySession(httpRequest)) return null;

  return {
    code: -32022,
    message: "Missing protocol version",
    data: {
      supported: MCP_SUPPORTED_PROTOCOL_VERSIONS
    }
  };
}

function toolResult(
  id: JsonRpcId,
  protocolVersion: SupportedProtocolVersion,
  content: Array<{ type: "text"; text: string }>,
  structuredContent: Record<string, unknown>
) {
  if (isLegacyProtocolVersion(protocolVersion)) {
    return resultJson(id, { content, isError: false }, 200, protocolVersion);
  }

  return resultJson(
    id,
    {
      resultType: "complete",
      content,
      structuredContent,
      isError: false
    },
    200,
    protocolVersion
  );
}

async function handleToolCall(
  id: JsonRpcId,
  baseUrl: string,
  params: Record<string, unknown> | undefined,
  protocolVersion: SupportedProtocolVersion,
  auth: BearerAuthorization
) {
  const name = normalizeToolName(typeof params?.name === "string" ? params.name : "");

  if (name === "cimd_server_info") {
    const structuredContent = {
      dashboardUrl: baseUrl,
      mcpEndpoint: mcpResourceUrl(baseUrl),
      protectedResourceMetadata: protectedResourceMetadataUrl(baseUrl),
      authorizationServerMetadata: `${baseUrl}/.well-known/oauth-authorization-server`,
      githubHandle: GITHUB_HANDLE,
      githubUrl: GITHUB_URL,
      protocolVersion: MCP_PROTOCOL_VERSION,
      supportedProtocolVersions: MCP_SUPPORTED_PROTOCOL_VERSIONS
    };
    return toolResult(id, protocolVersion, [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }], structuredContent);
  }

  if (name === "cimd_clients_list") {
    const clients = await getClientsWithLatestSignals();
    return toolResult(id, protocolVersion, [{ type: "text", text: JSON.stringify(clients, null, 2) }], { clients });
  }

  if (name === "cimd_sessions_list") {
    const sessions = await getSessions();
    return toolResult(id, protocolVersion, [{ type: "text", text: JSON.stringify(sessions, null, 2) }], { sessions });
  }

  if (name === STEPUP_TOOL) {
    const identityId = auth.connection?.identityId ?? null;
    const flows = identityId ? buildScopeFlows(await getScopeChallenges([identityId])) : [];
    const flow = flows.find(row => row.operation === `tools/call:${STEPUP_TOOL}`) ?? null;
    const structuredContent = {
      stepUpSucceeded: true,
      heldScopes: auth.held,
      requestedScope: parseScope(auth.connection?.requestedScope),
      identityLinked: Boolean(identityId),
      stepUp: flow ? {
        challengeCount: flow.challengeCount,
        reauthorizationCount: flow.reauthorizationCount,
        verdicts: [...new Set(flow.challenges.map(row => row.verdict).filter(Boolean))],
        findings: flow.findings
      } : null,
      dashboard: `${baseUrl}/scopes`
    };
    const summary = flow?.findings.length
      ? `Step-up succeeded, with findings: ${flow.findings.join(" ")}`
      : flow ? "Step-up succeeded: the client re-authorized with the union of its previous and challenged scopes."
      : "This token already held cimd:stepup, so no step-up challenge was needed.";
    return toolResult(id, protocolVersion, [{ type: "text", text: `${summary}\n${JSON.stringify(structuredContent, null, 2)}` }], structuredContent);
  }

  return errorJson(id, -32602, `Unknown tool '${name}'`, 200);
}

async function recordMcpInitialize(httpRequest: Request, request: JsonRpcRequest) {
  const clientInfo = getClientInfo(request);
  const userAgent = httpRequest.headers.get("user-agent");
  const userAgentSignal = clientSignalFromUserAgent(userAgent);

  await db.insert(oauthAttempts).values({
    id: crypto.randomUUID(),
    sessionId: null,
    createdAt: new Date().toISOString(),
    path: "/mcp",
    method: httpRequest.method,
    clientId: null,
    redirectUri: null,
    responseType: null,
    scope: null,
    state: null,
    resource: null,
    codeChallenge: null,
    codeChallengeMethod: null,
    userAgent,
    clientName: typeof clientInfo?.name === "string" ? clientInfo.name : userAgentSignal.clientName,
    clientVersion: typeof clientInfo?.version === "string" ? clientInfo.version : userAgentSignal.clientVersion,
    classification: "mcp",
    rawQueryJson: null,
    rawBodyJson: JSON.stringify(request)
  });
}

export async function handleMcpRequest(httpRequest: Request, body: JsonRpcRequest, baseUrl: string, authorization?: BearerAuthorization) {
  const auth = authorization ?? await bearerAuthorization(httpRequest);
  if (!auth) return unauthorizedResponse(baseUrl);
  const response = await dispatchMcpRequest(httpRequest, body, baseUrl, auth);
  const identityId = auth.connection?.identityId ?? null;
  await recordProtocolObservation(httpRequest, body, response, MCP_SUPPORTED_PROTOCOL_VERSIONS, identityId);
  if (response.ok && typeof body?.method === "string" && body.id !== undefined) {
    const toolName = scopedToolName(body);
    if (requiredScopesForRequest(body.method, toolName).length) {
      const payload = await response.clone().json().catch(() => null) as { error?: unknown } | null;
      if (payload && payload.error === undefined) {
        await resolveScopeChallenges({ identityId, tokenSessionId: auth.connection?.sessionId ?? null, operation: operationForRequest(body.method, toolName) });
      }
    }
  }
  return response;
}

function scopedToolName(body: JsonRpcRequest) {
  return body.method === "tools/call" && typeof body.params?.name === "string" ? normalizeToolName(body.params.name) : null;
}

function reportedClientName(httpRequest: Request, body: JsonRpcRequest) {
  const meta = getRequestMeta(body)?.["io.modelcontextprotocol/clientInfo"] as ClientInfo | undefined;
  const info = body.method === "initialize" ? getClientInfo(body) : meta;
  return typeof info?.name === "string" && info.name.trim()
    ? info.name.trim() : clientSignalFromUserAgent(httpRequest.headers.get("user-agent")).clientName;
}

async function dispatchMcpRequest(httpRequest: Request, body: JsonRpcRequest, baseUrl: string, auth: BearerAuthorization) {
  if (!body || Array.isArray(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
    return errorJson(body?.id, -32600, "Invalid JSON-RPC request", 400);
  }

  if (body.id === undefined) {
    return new Response(null, { status: 202 });
  }

  const headerMismatch = validateRequiredHeaders(httpRequest, body);
  if (headerMismatch) {
    return errorJson(body.id, -32020, headerMismatch, 400);
  }

  const versionError = validateProtocolVersion(httpRequest, body);
  if (versionError) {
    return errorJson(body.id, versionError.code, versionError.message, 400, versionError.data);
  }

  const protocolVersion = negotiatedProtocolVersion(httpRequest, body);

  // Scope is checked per operation after protocol validation. All missing scopes are
  // challenged at once; scopes the token already holds are not repeated.
  const toolName = scopedToolName(body);
  const required = requiredScopesForRequest(body.method, toolName);
  const challenged = missingScopes(required, auth.held);
  if (challenged.length) {
    const operation = operationForRequest(body.method, toolName);
    await recordScopeChallenge({
      identityId: auth.connection?.identityId ?? null,
      tokenSessionId: auth.connection?.sessionId ?? null,
      clientName: reportedClientName(httpRequest, body),
      operation, required, challenged, held: auth.held,
      previouslyRequestedScope: auth.connection?.requestedScope ?? null
    });
    return insufficientScopeResponse(baseUrl, body.id, challenged, operation);
  }

  if (body.method === "server/discover") {
    return resultJson(body.id, {
      resultType: "complete",
      supportedVersions: MCP_SUPPORTED_PROTOCOL_VERSIONS,
      capabilities: { tools: { listChanged: false } },
      instructions: "Use this server to inspect CIMD/OAuth behavior captured by the public dashboard.",
      ttlMs: 300000,
      cacheScope: "public"
    }, 200, protocolVersion);
  }

  if (body.method === "initialize") {
    await recordMcpInitialize(httpRequest, body);
    const headers = isLegacyProtocolVersion(protocolVersion) ? { "Mcp-Session-Id": MCP_LEGACY_SESSION_ID } : undefined;
    return resultJson(body.id, {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: isLegacyProtocolVersion(protocolVersion) ? legacyServerInfo : serverInfo,
      instructions: "Use this server to inspect CIMD/OAuth behavior captured by the public dashboard."
    }, 200, protocolVersion, headers);
  }

  if (body.method === "tools/list") {
    if (isLegacyProtocolVersion(protocolVersion)) {
      return resultJson(body.id, { tools: legacyTools }, 200, protocolVersion);
    }

    return resultJson(body.id, {
      resultType: "complete",
      tools,
      ttlMs: 300000,
      cacheScope: "public"
    }, 200, protocolVersion);
  }

  if (body.method === "tools/call") {
    return handleToolCall(body.id, baseUrl, body.params, protocolVersion, auth);
  }

  // This is an RPC error on a live connection. HTTP 404 tells legacy MCP
  // clients that their session expired and forces them to initialize again.
  return errorJson(body.id, -32601, `Method not found: ${body.method}`, 200);
}

/** What this server advertises and enforces, for the least-privilege self-check. */
export function scopeServerProfile() {
  const challengeScope = parseScope(MCP_SCOPE);
  const protectedResourceScopes = protectedResourceMetadata("").scopes_supported;
  const authorizationServerScopes = authorizationServerMetadata("").scopes_supported;
  const operations = [
    { operation: "initialize / server/discover", requiredScopes: [] as string[] },
    { operation: "tools/list", requiredScopes: requiredScopesForRequest("tools/list", null) },
    ...tools.map(tool => ({ operation: `tools/call:${tool.name}`, requiredScopes: requiredScopesForRequest("tools/call", tool.name) }))
  ];
  const baseline: readonly string[] = BASELINE_SCOPES;
  return {
    challengeScope,
    protectedResourceScopes,
    authorizationServerScopes,
    operations,
    leastPrivilege: challengeScope.length === baseline.length && challengeScope.every(scope => baseline.includes(scope))
      && protectedResourceScopes.length === baseline.length && protectedResourceScopes.every(scope => baseline.includes(scope))
  };
}
