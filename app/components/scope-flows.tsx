import Link from "next/link";

import type { ScopeFlow, ScopeFlowStatus } from "@/lib/oauth/scope-challenges";
import { STEPUP_RETRY_LIMIT, stepUpVerdictLabels, type StepUpVerdict } from "@/lib/oauth/scopes";

const statusLabels: Record<ScopeFlowStatus, { label: string; className: string }> = {
  compliant: { label: "Compliant step-up", className: "bg-emerald-50 text-emerald-800 ring-emerald-200" },
  awaiting_reauthorization: { label: "Challenged, no re-authorization yet", className: "bg-amber-50 text-amber-800 ring-amber-200" },
  awaiting_retry: { label: "Re-authorized, retry not observed", className: "bg-amber-50 text-amber-800 ring-amber-200" },
  non_compliant: { label: "Not compliant", className: "bg-red-50 text-red-800 ring-red-200" },
  uncorrelated: { label: "Shared token, not correlated", className: "bg-slate-100 text-slate-700 ring-slate-200" }
};

function Timestamp({ value }: { value: string | null }) {
  if (!value) return <span className="text-slate-400">—</span>;
  return <time dateTime={value} className="whitespace-nowrap">{value.replace("T", " ").replace(/\.\d+Z$/, " UTC")}</time>;
}

function Scopes({ value }: { value: string | null | undefined }) {
  if (value === null || value === undefined) return <span className="text-slate-400">Not supplied</span>;
  if (!value) return <span className="text-slate-400">None</span>;
  return <code className="font-mono text-xs">{value}</code>;
}

export function ScopeStatusBadge({ status }: { status: ScopeFlowStatus }) {
  const { label, className } = statusLabels[status];
  return <span className={`w-fit whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-medium ring-1 ${className}`}>{label}</span>;
}

export function ScopeFlowNote() {
  return (
    <p className="mt-2 max-w-4xl text-sm text-slate-600">
      Calling <code className="font-mono">cimd_stepup_probe</code> without <code className="font-mono">cimd:stepup</code> returns
      HTTP 403 <code className="font-mono">insufficient_scope</code> naming only the missing scopes. Under MCP 2026-07-28 the
      client should re-authorize with the union of its previously requested scopes and the challenged scopes, retry
      no more than a few times (limit here: {STEPUP_RETRY_LIMIT - 1} repeats with a challenged token), and then retry the operation. <Link className="text-sky-700 underline" href="/scopes#how-to-read">How to read this</Link>.
    </p>
  );
}

type FlowWithClient = ScopeFlow & { client?: { name: string; href: string | null } };

export function ScopeFlows({ flows }: { flows: FlowWithClient[] }) {
  if (!flows.length) {
    return <p className="mt-4 text-sm text-slate-500">No insufficient_scope challenges recorded. Ask the connected client to call <code className="font-mono">cimd_stepup_probe</code>.</p>;
  }
  return (
    <div className="mt-5 grid gap-4">
      {flows.map(flow => (
        <article key={flow.key} className="rounded-md border border-line bg-slate-50 p-4">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0">
              {flow.client ? (
                <p className="wrap-anywhere font-medium text-ink">
                  {flow.client.href ? <Link className="underline hover:text-sky-800" href={flow.client.href}>{flow.client.name}</Link> : flow.client.name}
                </p>
              ) : null}
              <p className="mt-1 font-mono text-xs text-slate-600">{flow.operation}</p>
            </div>
            <ScopeStatusBadge status={flow.status} />
          </div>
          <dl className="mt-3 grid gap-3 text-xs text-slate-700 sm:grid-cols-4">
            <div><dt className="uppercase tracking-wide text-slate-500">Challenges</dt><dd className="mt-1">{flow.challengeCount}</dd></div>
            <div><dt className="uppercase tracking-wide text-slate-500">Re-authorizations</dt><dd className="mt-1">{flow.reauthorizationCount}</dd></div>
            <div><dt className="uppercase tracking-wide text-slate-500">Max same-token repeats</dt><dd className="mt-1">{flow.maxSameTokenRetries}</dd></div>
            <div><dt className="uppercase tracking-wide text-slate-500">Retry succeeded</dt><dd className="mt-1"><Timestamp value={flow.resolvedAt} /></dd></div>
          </dl>
          {flow.findings.length ? (
            <ul className="mt-3 list-disc pl-5 text-sm text-red-700">
              {flow.findings.map(finding => <li key={finding}>{finding}</li>)}
            </ul>
          ) : null}
          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-line uppercase tracking-wide text-slate-500">
                <tr>
                  <th scope="col" className="px-2 py-2">Challenged at</th>
                  <th scope="col" className="px-2 py-2">Token held</th>
                  <th scope="col" className="px-2 py-2">Previously requested</th>
                  <th scope="col" className="px-2 py-2">Challenge scope</th>
                  <th scope="col" className="px-2 py-2">Re-authorization requested</th>
                  <th scope="col" className="px-2 py-2">Verdict</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {flow.challenges.map(row => (
                  <tr key={row.id} className="align-top">
                    <td className="px-2 py-2"><Timestamp value={row.createdAt} />{row.sameTokenRetry ? <p className="mt-1 text-amber-800">Repeat #{row.sameTokenRetry} with same token</p> : null}</td>
                    <td className="px-2 py-2"><Scopes value={row.heldScope} /></td>
                    <td className="px-2 py-2"><Scopes value={row.previouslyRequestedScope} /></td>
                    <td className="px-2 py-2"><Scopes value={row.challengedScope} /></td>
                    <td className="px-2 py-2">
                      {row.reauthAttemptId ? <><Scopes value={row.reauthRequestedScope} />{row.reauthSessionId ? <p className="mt-1"><Link className="text-sky-700 underline" href={`/sessions/${encodeURIComponent(row.reauthSessionId)}`}>session</Link></p> : null}</> : <span className="text-slate-400">Not observed</span>}
                    </td>
                    <td className={`px-2 py-2 ${row.verdict === "union" ? "text-emerald-700" : row.verdict ? "text-red-700" : "text-slate-400"}`}>
                      {row.verdict ? stepUpVerdictLabels[row.verdict as StepUpVerdict] ?? row.verdict : "Pending"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </article>
      ))}
    </div>
  );
}
