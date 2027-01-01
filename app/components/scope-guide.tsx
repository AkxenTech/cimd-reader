import { SCOPE_READ, SCOPE_STEPUP, STEPUP_RETRY_LIMIT, STEPUP_TOOL } from "@/lib/oauth/scopes";

const UNION = `${SCOPE_READ} ${SCOPE_STEPUP}`;

function Code({ children }: { children: React.ReactNode }) {
  return <code className="font-mono text-xs">{children}</code>;
}

const steps: { title: string; body: React.ReactNode; scope: string }[] = [
  {
    title: "Connect",
    body: <>The client calls <Code>/mcp</Code> without a token. The server replies 401 and names the minimal scope in <Code>WWW-Authenticate</Code>.</>,
    scope: `challenge: ${SCOPE_READ}`
  },
  {
    title: "First sign-in",
    body: <>The client authorizes with the scope the 401 named, and nothing more. It can now list tools.</>,
    scope: `requests: ${SCOPE_READ}`
  },
  {
    title: "Call the probe",
    body: <>Prompt the client to call <Code>{STEPUP_TOOL}</Code>. It needs both scopes, so the server replies 403 <Code>insufficient_scope</Code> naming only the missing one.</>,
    scope: `challenge: ${SCOPE_STEPUP}`
  },
  {
    title: "Step up",
    body: <>The client signs in again with the union of what it asked for before and what the challenge named. It must not drop the old scope or ignore the new one.</>,
    scope: `requests: ${UNION}`
  },
  {
    title: "Retry",
    body: <>The client retries the call with the new token and it succeeds. The flow turns green.</>,
    scope: `token holds: ${UNION}`
  }
];

const columns: { name: string; meaning: string; expected: string }[] = [
  { name: "Challenges", meaning: "How many 403s the server returned for this tool.", expected: "1" },
  { name: "Re-authorizations", meaning: "How many times the client signed in again after a 403.", expected: "1" },
  { name: "Max same-token repeats", meaning: "How many times the client re-sent a token that was already rejected.", expected: `0 (${STEPUP_RETRY_LIMIT} or more is flagged)` },
  { name: "Retry succeeded", meaning: "When the call worked with the new token. “—” means it never did.", expected: "A timestamp" },
  { name: "Challenged at", meaning: "When the 403 happened. “Repeat #N with same token” marks a re-sent rejected token.", expected: "A time, no repeat label" },
  { name: "Token held", meaning: "Scopes on the token the client used for the call.", expected: SCOPE_READ },
  { name: "Previously requested", meaning: "What the client asked for at its last sign-in. “Not supplied” means it sent no scope.", expected: SCOPE_READ },
  { name: "Challenge scope", meaning: "What the server said was missing.", expected: SCOPE_STEPUP },
  { name: "Re-authorization requested", meaning: "What the client asked for when it signed in again. “Not observed” means it never did.", expected: UNION },
  { name: "Verdict", meaning: "Whether that re-authorization requested the right scopes.", expected: "Union (compliant)" }
];

const badges: { label: string; className: string; meaning: string }[] = [
  { label: "Compliant step-up", className: "bg-emerald-50 text-emerald-800 ring-emerald-200", meaning: "Re-authorized with the union and the retry succeeded." },
  { label: "Challenged, no re-authorization yet", className: "bg-amber-50 text-amber-800 ring-amber-200", meaning: "Got the 403 but has not signed in again. Often means the client does not support step-up." },
  { label: "Re-authorized, retry not observed", className: "bg-amber-50 text-amber-800 ring-amber-200", meaning: "Signed in again correctly but has not retried the call yet." },
  { label: "Not compliant", className: "bg-red-50 text-red-800 ring-red-200", meaning: "Dropped its old scope, ignored the challenge, or looped. The red finding says which." },
  { label: "Shared token, not correlated", className: "bg-slate-100 text-slate-700 ring-slate-200", meaning: "Used the shared test token, so it cannot be tied to a client sign-in." }
];

const mistakes: { name: string; requests: string; result: string }[] = [
  { name: "Drops previous scopes", requests: SCOPE_STEPUP, result: `403 again, now missing ${SCOPE_READ}` },
  { name: "Ignores challenge", requests: SCOPE_READ, result: `403 again, still missing ${SCOPE_STEPUP}` },
  { name: "Retry loop", requests: "Does not sign in again", result: "403 on every repeat with the same token" }
];

export const STEPUP_PROMPT = `Call the ${STEPUP_TOOL} tool.`;

export function ScopeGuide() {
  return (
    <section id="how-to-read" className="mt-5 scroll-mt-4 rounded-lg border border-line bg-white p-5 shadow-sm sm:p-6">
      <h2 className="text-lg font-semibold">How to read this</h2>

      <div className="mt-4 rounded-md border border-sky-200 bg-sky-50 p-4">
        <p className="text-xs font-medium uppercase tracking-wide text-sky-800">Prompt your client</p>
        <p className="mt-1 text-sm text-slate-700">
          Connect the client to <Code>/mcp</Code>, sign in, then send it this prompt to start a step-up:
        </p>
        <pre className="mt-2 overflow-x-auto rounded bg-white px-3 py-2 font-mono text-sm text-ink ring-1 ring-sky-200">{STEPUP_PROMPT}</pre>
        <p className="mt-2 text-xs text-slate-600">
          Once a client holds <Code>{SCOPE_STEPUP}</Code> the probe succeeds without a challenge. To test again, clear the client&apos;s stored sign-in first.
        </p>
      </div>

      <h3 className="mt-6 text-sm font-semibold text-ink">The correct flow</h3>
      <ol className="mt-3 grid gap-3 md:grid-cols-5">
        {steps.map((step, index) => (
          <li key={step.title} className="rounded-md border border-line bg-slate-50 p-3">
            <p className="text-xs font-medium uppercase tracking-wide text-slate-500">Step {index + 1}</p>
            <p className="mt-1 font-medium text-ink">{step.title}</p>
            <p className="mt-1 text-xs text-slate-600">{step.body}</p>
            <p className="mt-2 font-mono text-xs text-emerald-800">{step.scope}</p>
          </li>
        ))}
      </ol>

      <h3 className="mt-6 text-sm font-semibold text-ink">Common mistakes</h3>
      <div className="mt-2 overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-line text-xs uppercase tracking-wide text-slate-500">
            <tr><th scope="col" className="px-3 py-2">Mistake</th><th scope="col" className="px-3 py-2">Re-authorization requests</th><th scope="col" className="px-3 py-2">Result</th></tr>
          </thead>
          <tbody className="divide-y divide-line">
            {mistakes.map(row => (
              <tr key={row.name}><td className="px-3 py-2">{row.name}</td><td className="px-3 py-2 font-mono text-xs">{row.requests}</td><td className="px-3 py-2 text-xs text-red-700">{row.result}</td></tr>
            ))}
          </tbody>
        </table>
      </div>

      <details className="mt-6">
        <summary className="cursor-pointer text-sm font-semibold text-ink">Status badges</summary>
        <ul className="mt-3 grid gap-2">
          {badges.map(badge => (
            <li key={badge.label} className="flex flex-col gap-1 text-sm sm:flex-row sm:items-center sm:gap-3">
              <span className={`w-fit whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-medium ring-1 ${badge.className}`}>{badge.label}</span>
              <span className="text-slate-600">{badge.meaning}</span>
            </li>
          ))}
        </ul>
      </details>

      <details className="mt-4">
        <summary className="cursor-pointer text-sm font-semibold text-ink">Fields and their expected values</summary>
        <div className="mt-3 overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-line text-xs uppercase tracking-wide text-slate-500">
              <tr><th scope="col" className="px-3 py-2">Field</th><th scope="col" className="px-3 py-2">Meaning</th><th scope="col" className="px-3 py-2">Compliant client</th></tr>
            </thead>
            <tbody className="divide-y divide-line">
              {columns.map(row => (
                <tr key={row.name} className="align-top">
                  <td className="whitespace-nowrap px-3 py-2 font-medium">{row.name}</td>
                  <td className="px-3 py-2 text-slate-600">{row.meaning}</td>
                  <td className="px-3 py-2 font-mono text-xs text-emerald-800">{row.expected}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </section>
  );
}
