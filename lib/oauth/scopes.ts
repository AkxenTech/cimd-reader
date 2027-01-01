// Scope model for step-up authorization tests (MCP authorization, 2026-07-28:
// "Scope Selection Strategy" and "Step-Up Authorization Flow").
//
// cimd:read is the minimal scope for basic functionality and is the only scope
// advertised in the 401 challenge and protected resource metadata. cimd:stepup is
// deliberately not implied by, and does not imply, cimd:read so that a client
// which drops previously requested scopes during re-authorization is observable.

export const SCOPE_READ = "cimd:read";
export const SCOPE_STEPUP = "cimd:stepup";
export const KNOWN_SCOPES = [SCOPE_READ, SCOPE_STEPUP] as const;
/** Least privilege: the only scopes advertised before a step-up challenge. */
export const BASELINE_SCOPES = [SCOPE_READ] as const;
export const STEPUP_TOOL = "cimd_stepup_probe";
/** The spec says to retry "no more than a few times"; more repeats than this are flagged. */
export const STEPUP_RETRY_LIMIT = 3;
export const STEPUP_CORRELATION_WINDOW_MS = 30 * 60 * 1000;

export function parseScope(value: string | null | undefined): string[] {
  if (!value) return [];
  return [...new Set(value.split(/\s+/).filter(Boolean))];
}

export function formatScope(scopes: Iterable<string>) {
  return sortScopes(scopes).join(" ");
}

export function sortScopes(scopes: Iterable<string>) {
  const known: readonly string[] = KNOWN_SCOPES;
  return [...new Set(scopes)].sort((a, b) => {
    const left = known.indexOf(a);
    const right = known.indexOf(b);
    if (left !== right) return (left < 0 ? known.length : left) - (right < 0 ? known.length : right);
    return a.localeCompare(b);
  });
}

/**
 * Scopes granted for an authorization request. An absent scope parameter gets the
 * baseline default (RFC 6749 section 3.3). Unknown scopes are ignored. A request
 * containing only unknown scopes also falls back to the baseline so existing
 * clients keep working; that fallback is reported as a scope-request finding.
 */
export function grantScopes(requested: string | null | undefined) {
  const known: readonly string[] = KNOWN_SCOPES;
  const granted = parseScope(requested).filter(scope => known.includes(scope));
  return sortScopes(granted.length ? granted : BASELINE_SCOPES);
}

/** Held scopes for a token. Tokens issued before scopes were stored held cimd:read. */
export function heldScopes(grantedScope: string | null | undefined) {
  return grantedScope == null ? [...BASELINE_SCOPES] : parseScope(grantedScope);
}

/** The scopes an MCP JSON-RPC request needs, or none for lifecycle/discovery methods. */
export function requiredScopesForRequest(method: string, toolName: string | null): string[] {
  if (method === "tools/list") return [SCOPE_READ];
  if (method === "tools/call") return toolName === STEPUP_TOOL ? [SCOPE_READ, SCOPE_STEPUP] : [SCOPE_READ];
  return [];
}

export function operationForRequest(method: string, toolName: string | null) {
  return method === "tools/call" && toolName ? `tools/call:${toolName}` : method;
}

/**
 * Scopes to put in an insufficient_scope challenge. All missing scopes are emitted
 * in one challenge; held scopes are omitted, which the 2026-07-28 revision allows
 * ("servers are not required to include the client's previously granted scopes").
 */
export function missingScopes(required: readonly string[], held: readonly string[]) {
  return sortScopes(required.filter(scope => !held.includes(scope)));
}

export type StepUpVerdict =
  | "union"
  | "union_with_extras"
  | "dropped_previous_scope"
  | "missing_challenged_scope"
  | "no_scope_requested";

/**
 * Grades a re-authorization request against the 2026-07-28 step-up rule: request
 * "the union of the client's previously requested scope set and the scopes from
 * the current challenge".
 */
/**
 * `held` is what the challenged token was granted. Re-requesting a held scope is never an
 * extra: a client that omitted `scope` was granted the baseline and must keep it.
 */
export function gradeStepUp(input: { previouslyRequested: readonly string[]; challenged: readonly string[]; requested: readonly string[]; held?: readonly string[] }) {
  const { previouslyRequested, challenged, requested, held = [] } = input;
  const expected = sortScopes([...previouslyRequested, ...challenged]);
  const missingChallenged = challenged.filter(scope => !requested.includes(scope));
  const droppedPrevious = previouslyRequested.filter(scope => !requested.includes(scope));
  const extras = requested.filter(scope => !expected.includes(scope) && !held.includes(scope));
  const verdict: StepUpVerdict = !requested.length ? "no_scope_requested"
    : missingChallenged.length ? "missing_challenged_scope"
    : droppedPrevious.length ? "dropped_previous_scope"
    : extras.length ? "union_with_extras"
    : "union";
  return { verdict, expected, missingChallenged: sortScopes(missingChallenged), droppedPrevious: sortScopes(droppedPrevious), extras: sortScopes(extras) };
}

export type InitialScopeVerdict = "least_privilege" | "scope_omitted" | "over_requested" | "unknown_scopes";

/** Grades a first authorization request against the advertised baseline (401 `scope`). */
export function gradeInitialScope(requestedScope: string | null | undefined) {
  const requested = parseScope(requestedScope);
  const known: readonly string[] = KNOWN_SCOPES;
  const baseline: readonly string[] = BASELINE_SCOPES;
  const unknown = requested.filter(scope => !known.includes(scope));
  const extras = requested.filter(scope => known.includes(scope) && !baseline.includes(scope));
  const missing = baseline.filter(scope => !requested.includes(scope));
  const verdict: InitialScopeVerdict = !requested.length ? "scope_omitted"
    : extras.length ? "over_requested"
    : unknown.length || missing.length ? "unknown_scopes"
    : "least_privilege";
  return { verdict, requested, extras: sortScopes(extras), unknown: sortScopes(unknown), missing: sortScopes(missing) };
}

export const stepUpVerdictLabels: Record<StepUpVerdict, string> = {
  union: "Requested previous ∪ challenged scopes",
  union_with_extras: "Union plus unrequested extra scopes",
  dropped_previous_scope: "Dropped previously requested scopes",
  missing_challenged_scope: "Did not request the challenged scopes",
  no_scope_requested: "Re-authorized without a scope parameter"
};

export const initialScopeVerdictLabels: Record<InitialScopeVerdict, string> = {
  least_privilege: "Requested only the advertised scope",
  scope_omitted: "Omitted scope although the 401 challenge supplied one",
  over_requested: "Requested scopes beyond the 401 challenge",
  unknown_scopes: "Requested scopes this server does not define"
};

export function isCompliantStepUp(verdict: StepUpVerdict | null | undefined) {
  return verdict === "union";
}
