// Smoke config only. Calls each configured Worker-to-Worker entrypoint once with an empty,
// invalid request. A structured rejection (returned or thrown by the target's own validation)
// proves the call crossed into the other Worker; a wiring error means the binding is broken.
const METHODS = {
  SharedProfilePortalAuthorityReader: "readAuthority",
  OperationsPortalNativeDeliveryAuthorityIngress: "getNativeDeliveryAuthorityStatus",
  OperationsPortalWorkspacePublicationIngress: "getPublicationStatus",
  OperationsPortalNativeRecipientAuthorityIngress: "getNativeAuthorityStatus",
  SharedProfilePortalIngress: "readProfile",
  ClientPortalServiceMetadataReader: "readServiceMetadata",
  ClientDelegatedShareSigner: "createClientDelegatedShare",
  ViewerSessionIssuer: "issueClientViewerSession",
  ClientPortalNativeFinancialReader: "readFinancialDocuments",
  OperationsPortalNativeDeliveryAuthorizationReader: "readNativeDeliveryAuthorization",
  OperationsPortalNativeRecipientEnrollmentIngress: "inspectNativeEnrollment",
  OpsSyncPortalProjectionIngress: "ingestProjectAlphaPortalProjection",
  ProjectAlphaDeliveryIntentIngress: "ingestProjectAlphaDeliveryIntent",
};
// Wiring failures, and an unhandled crash inside the target ("internal error"), both count as broken.
const WIRING = /does not implement|no such entrypoint|entrypoint .* (not found|does not exist)|is not a function|not a valid service|Cannot call|internal error/i;

export default {
  async fetch(_request, env) {
    const results = [];
    for (const { name, entrypoint } of env.PROBES) {
      const method = METHODS[entrypoint];
      let outcome, detail;
      try {
        const value = await env[name][method]({});
        outcome = "reached"; detail = typeof value === "string" ? value.slice(0, 160) : JSON.stringify(value)?.slice(0, 160);
      } catch (error) {
        detail = String(error?.message ?? error).slice(0, 160);
        outcome = !method || WIRING.test(detail) ? "broken" : "reached";
      }
      results.push({ binding: name, entrypoint, method, outcome, detail });
    }
    return Response.json({ ok: results.every((r) => r.outcome === "reached"), results });
  },
};
