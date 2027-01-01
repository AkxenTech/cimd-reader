import Link from "next/link";

import { ScopeFlowNote, ScopeFlows } from "@/app/components/scope-flows";
import { ScopeGuide } from "@/app/components/scope-guide";
import { getScopeReport } from "@/lib/db/queries";
import { scopeServerProfile } from "@/lib/mcp/protocol";
import { initialScopeVerdictLabels } from "@/lib/oauth/scopes";

export const dynamic = "force-dynamic";

function ScopeList({ scopes }: { scopes: readonly string[] }) {
  return scopes.length ? <code className="font-mono text-xs">{scopes.join(" ")}</code> : <span className="text-slate-400">None</span>;
}

export default async function ScopesPage() {
  const server = scopeServerProfile();
  const { flows, initialRequests } = await getScopeReport();

  return (
    <main className="mx-auto max-w-7xl px-4 py-8 sm:px-6">
      <section className="rounded-lg border border-line bg-white p-5 shadow-sm sm:p-6">
        <p className="text-sm font-medium uppercase tracking-[0.18em] text-slate-500">MCP authorization</p>
        <h1 className="mt-2 text-3xl font-semibold tracking-tight text-ink">Scope step-up</h1>
        <p className="mt-2 max-w-4xl text-sm text-slate-600">
          Checks the MCP 2026-07-28 scope rules: the server advertises only the minimal scope, clients request what the
          401 challenge names, and clients step up when a 403 <code className="font-mono">insufficient_scope</code> challenge names more. JSON: <Link className="text-sky-700 underline" href="/api/scopes">/api/scopes</Link>.
        </p>
      </section>

      <ScopeGuide />

      <section className="mt-5 rounded-lg border border-line bg-white p-5 shadow-sm sm:p-6">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <h2 className="text-lg font-semibold">Server least-privilege profile</h2>
          <span className={`w-fit rounded-full px-2.5 py-1 text-xs font-medium ring-1 ${server.leastPrivilege ? "bg-emerald-50 text-emerald-800 ring-emerald-200" : "bg-red-50 text-red-800 ring-red-200"}`}>
            {server.leastPrivilege ? "Advertises only the minimal scope" : "Advertises more than the minimal scope"}
          </span>
        </div>
        <dl className="mt-4 grid gap-4 text-sm md:grid-cols-3">
          <div><dt className="text-xs font-medium uppercase tracking-wide text-slate-500">401 WWW-Authenticate scope</dt><dd className="mt-1"><ScopeList scopes={server.challengeScope} /></dd></div>
          <div><dt className="text-xs font-medium uppercase tracking-wide text-slate-500">Protected resource scopes_supported</dt><dd className="mt-1"><ScopeList scopes={server.protectedResourceScopes} /></dd></div>
          <div><dt className="text-xs font-medium uppercase tracking-wide text-slate-500">Authorization server scopes_supported</dt><dd className="mt-1"><ScopeList scopes={server.authorizationServerScopes} /></dd></div>
        </dl>
        <table className="mt-5 w-full text-left text-sm">
          <thead className="border-b border-line text-xs uppercase tracking-wide text-slate-500">
            <tr><th scope="col" className="px-3 py-2">Operation</th><th scope="col" className="px-3 py-2">Required scopes</th></tr>
          </thead>
          <tbody className="divide-y divide-line">
            {server.operations.map(row => (
              <tr key={row.operation}><td className="px-3 py-2 font-mono text-xs">{row.operation}</td><td className="px-3 py-2"><ScopeList scopes={row.requiredScopes} /></td></tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="mt-5 rounded-lg border border-line bg-white p-5 shadow-sm sm:p-6">
        <h2 className="text-lg font-semibold">Step-up flows</h2>
        <ScopeFlowNote />
        <ScopeFlows flows={flows} />
      </section>

      <section className="mt-5 rounded-lg border border-line bg-white p-5 shadow-sm sm:p-6">
        <h2 className="text-lg font-semibold">Initial scope requests</h2>
        <p className="mt-2 max-w-4xl text-sm text-slate-600">
          Authorization requests that did not follow a step-up challenge. The 401 challenge names <code className="font-mono">{server.challengeScope.join(" ")}</code>,
          which clients should use before falling back to <code className="font-mono">scopes_supported</code>. Most recent first.
        </p>
        {initialRequests.length ? (
          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-line text-xs uppercase tracking-wide text-slate-500">
                <tr>
                  <th scope="col" className="px-3 py-2">Client</th>
                  <th scope="col" className="px-3 py-2">Requested scope</th>
                  <th scope="col" className="px-3 py-2">Finding</th>
                  <th scope="col" className="px-3 py-2">At</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {initialRequests.map(row => (
                  <tr key={row.attemptId} className="align-top">
                    <td className="px-3 py-2">
                      <p className="wrap-anywhere font-medium">{row.client.href ? <Link className="underline hover:text-sky-800" href={row.client.href}>{row.client.name}</Link> : row.client.name}</p>
                      <p className="wrap-anywhere mt-1 font-mono text-xs text-slate-500">{row.clientId ?? "No client_id"}</p>
                    </td>
                    <td className="px-3 py-2">{row.scope ? <code className="font-mono text-xs">{row.scope}</code> : <span className="text-slate-400">Not supplied</span>}</td>
                    <td className={`px-3 py-2 text-xs ${row.verdict === "least_privilege" ? "text-emerald-700" : "text-amber-800"}`}>{initialScopeVerdictLabels[row.verdict]}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-xs">
                      {row.sessionId ? <Link className="text-sky-700 underline" href={`/sessions/${encodeURIComponent(row.sessionId)}`}>{row.createdAt.replace("T", " ").replace(/\.\d+Z$/, " UTC")}</Link> : row.createdAt}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <p className="mt-4 text-sm text-slate-500">No authorization requests recorded.</p>}
      </section>
    </main>
  );
}
