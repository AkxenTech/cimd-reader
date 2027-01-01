import { and, desc, eq, gt, inArray, isNull, lte } from "drizzle-orm";

import { db } from "@/lib/db";
import { scopeChallenges, type ScopeChallenge } from "@/lib/db/schema";
import { oauthIdentityId } from "@/lib/clients/identity";
import {
  STEPUP_CORRELATION_WINDOW_MS,
  STEPUP_RETRY_LIMIT,
  formatScope,
  gradeStepUp,
  parseScope,
  type StepUpVerdict
} from "@/lib/oauth/scopes";

// Only scope names, operations and identity links are stored, never tokens or tool arguments.
export async function recordScopeChallenge(input: {
  identityId: string | null;
  tokenSessionId: string | null;
  clientName: string | null;
  operation: string;
  required: readonly string[];
  challenged: readonly string[];
  held: readonly string[];
  previouslyRequestedScope: string | null;
}) {
  const row = {
    id: crypto.randomUUID(),
    identityId: input.identityId,
    tokenSessionId: input.tokenSessionId,
    clientName: input.clientName,
    operation: input.operation,
    requiredScope: formatScope(input.required),
    challengedScope: formatScope(input.challenged),
    heldScope: formatScope(input.held),
    previouslyRequestedScope: input.previouslyRequestedScope,
    createdAt: new Date().toISOString()
  };
  await db.insert(scopeChallenges).values(row);
  return row;
}

/**
 * Called for every /authorize request. Open challenges for the same exact OAuth
 * identity within the correlation window are answered by this request and graded
 * against the union rule. Returns the graded rows; an empty list means this was
 * not a step-up re-authorization.
 */
export async function answerScopeChallenges(input: {
  issuer: string; clientId: string | null; attemptId: string; sessionId: string; requestedScope: string | null;
}) {
  if (!input.clientId) return [];
  const identityId = oauthIdentityId(input.issuer, input.clientId);
  const now = new Date();
  const open = await db.select().from(scopeChallenges).where(and(
    eq(scopeChallenges.identityId, identityId),
    isNull(scopeChallenges.reauthAttemptId),
    gt(scopeChallenges.createdAt, new Date(now.getTime() - STEPUP_CORRELATION_WINDOW_MS).toISOString()),
    lte(scopeChallenges.createdAt, now.toISOString())
  ));
  const requested = parseScope(input.requestedScope);
  const graded = [];
  for (const challenge of open) {
    const grade = gradeStepUp({
      previouslyRequested: parseScope(challenge.previouslyRequestedScope),
      challenged: parseScope(challenge.challengedScope),
      requested,
      held: parseScope(challenge.heldScope)
    });
    await db.update(scopeChallenges).set({
      reauthAttemptId: input.attemptId,
      reauthSessionId: input.sessionId,
      reauthRequestedScope: input.requestedScope,
      reauthAt: now.toISOString(),
      verdict: grade.verdict
    }).where(and(eq(scopeChallenges.id, challenge.id), isNull(scopeChallenges.reauthAttemptId)));
    graded.push({ ...challenge, ...grade });
  }
  return graded;
}

/** A successful call of a previously challenged operation resolves its open challenges. */
export async function resolveScopeChallenges(input: { identityId: string | null; tokenSessionId: string | null; operation: string }) {
  if (!input.identityId) return;
  const now = new Date().toISOString();
  await db.update(scopeChallenges).set({ resolvedAt: now }).where(and(
    eq(scopeChallenges.identityId, input.identityId),
    eq(scopeChallenges.operation, input.operation),
    isNull(scopeChallenges.resolvedAt),
    lte(scopeChallenges.createdAt, now)
  ));
}

export async function getScopeChallenges(identityIds?: string[]) {
  if (identityIds && !identityIds.length) return [];
  const query = db.select().from(scopeChallenges);
  const rows = identityIds
    ? await query.where(inArray(scopeChallenges.identityId, identityIds)).orderBy(desc(scopeChallenges.createdAt))
    : await query.orderBy(desc(scopeChallenges.createdAt));
  return rows;
}

export type ScopeFlowStatus = "compliant" | "awaiting_reauthorization" | "awaiting_retry" | "non_compliant" | "uncorrelated";

export type ScopeFlow = {
  key: string;
  identityId: string | null;
  operation: string;
  clientName: string | null;
  status: ScopeFlowStatus;
  findings: string[];
  challengeCount: number;
  reauthorizationCount: number;
  maxSameTokenRetries: number;
  resolvedAt: string | null;
  firstChallengeAt: string;
  lastChallengeAt: string;
  challenges: (ScopeChallenge & { sameTokenRetry: number })[];
};

/**
 * Groups challenges by exact identity and operation and evaluates the client's
 * behavior: union re-authorization, bounded retries, and a successful retry.
 */
export function buildScopeFlows(rows: ScopeChallenge[]): ScopeFlow[] {
  const ordered = [...rows].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  // An episode is one identity and operation from its first challenge until a
  // successful retry, or until the correlation window passes without activity.
  const groups = new Map<string, ScopeChallenge[]>();
  const current = new Map<string, string>();
  for (const row of ordered) {
    // Challenges without an identity (shared legacy token) cannot be correlated with a re-authorization.
    if (!row.identityId) { groups.set(`unlinked:${row.id}`, [row]); continue; }
    const base = `${row.identityId}:${row.operation}`;
    const key = current.get(base);
    const previous = key ? groups.get(key)!.at(-1)! : null;
    const closed = !previous
      || (previous.resolvedAt !== null && previous.resolvedAt <= row.createdAt)
      || Date.parse(row.createdAt) - Date.parse(previous.createdAt) > STEPUP_CORRELATION_WINDOW_MS;
    if (closed) {
      const episode = `${base}:${row.id}`;
      current.set(base, episode);
      groups.set(episode, [row]);
    } else groups.get(key!)!.push(row);
  }
  const flows = [...groups.entries()].map(([key, challenges]) => {
    const seen = new Map<string, number>();
    const annotated = challenges.map(row => {
      const tokenKey = row.tokenSessionId ?? row.id;
      const sameTokenRetry = seen.get(tokenKey) ?? 0;
      seen.set(tokenKey, sameTokenRetry + 1);
      return { ...row, sameTokenRetry };
    });
    const reauthorizations = new Set(challenges.map(row => row.reauthAttemptId).filter(Boolean));
    const verdicts = [...new Set(challenges.map(row => row.verdict).filter(Boolean))] as StepUpVerdict[];
    const maxSameTokenRetries = Math.max(0, ...annotated.map(row => row.sameTokenRetry));
    const last = challenges.at(-1)!;
    const resolvedAt = last.resolvedAt;
    const findings: string[] = [];
    for (const verdict of verdicts) {
      if (verdict === "dropped_previous_scope") findings.push("Re-authorization dropped previously requested scopes instead of requesting their union with the challenge.");
      if (verdict === "missing_challenged_scope") findings.push("Re-authorization did not request the scopes named in the insufficient_scope challenge.");
      if (verdict === "no_scope_requested") findings.push("Re-authorization omitted the scope parameter.");
      if (verdict === "union_with_extras") findings.push("Re-authorization requested scopes beyond the previous set and the challenge.");
    }
    if (maxSameTokenRetries >= STEPUP_RETRY_LIMIT) findings.push(`Retried ${maxSameTokenRetries} times with a token that had already been challenged (limit ${STEPUP_RETRY_LIMIT - 1}).`);
    if (reauthorizations.size > STEPUP_RETRY_LIMIT) findings.push(`Re-authorized ${reauthorizations.size} times for one operation without succeeding within the retry limit.`);
    const status: ScopeFlowStatus = !last.identityId ? "uncorrelated"
      : findings.length ? "non_compliant"
      : resolvedAt ? "compliant"
      : last.reauthAttemptId ? "awaiting_retry"
      : "awaiting_reauthorization";
    return {
      key, identityId: last.identityId, operation: last.operation,
      clientName: [...challenges].reverse().find(row => row.clientName)?.clientName ?? null,
      status, findings, challengeCount: challenges.length, reauthorizationCount: reauthorizations.size,
      maxSameTokenRetries, resolvedAt, firstChallengeAt: challenges[0].createdAt, lastChallengeAt: last.createdAt,
      challenges: annotated.reverse()
    };
  });
  return flows.sort((a, b) => b.lastChallengeAt.localeCompare(a.lastChallengeAt));
}
