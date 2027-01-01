import type { McpProtocolObservation } from "@/lib/db/schema";

export function protocolObservationStatus(row: McpProtocolObservation) {
  // These method errors are emitted only after protocol/header validation.
  // Existing rows retain their original wire outcome and error evidence.
  // -32003 accompanies HTTP 403 insufficient_scope: the protocol version was accepted.
  const methodError = row.phase === "request" && (row.errorCode === -32601 || row.errorCode === -32602 || row.errorCode === -32003);
  const protocolVersion = row.selectedVersion ?? (methodError ? row.requestedVersion : null);
  const protocolStatus = methodError ? "accepted" : row.outcome;
  const requestStatus = row.errorCode === -32003 ? "insufficient_scope"
    : row.errorCode === -32601 ? "unsupported_method"
    : row.errorCode === -32602 ? "invalid_params"
    : row.outcome === "rejected" ? "failed" : "succeeded";
  return { protocolVersion, protocolStatus, requestStatus };
}
