// Placeholder for a Cloudflare platform binding (R2, queue, workflow, email, Stream, Durable
// Object) that stream C has not yet replaced on K3s. The binding exists, so feature checks
// still see it, but any use throws a clear error instead of silently doing nothing.
// Kinds whose Cloudflare methods return promises reject, so callers' .catch() still sees the error.
const ASYNC_KINDS = new Set(["r2", "queue", "workflow", "send_email"]);

export default function makePlatformStub(env) {
  const fail = (method) => {
    const error = new Error(`${env.kind} binding ${env.binding} is not available on the K3s runtime yet (stream C); called ${method}()`);
    if (ASYNC_KINDS.has(env.kind)) return Promise.reject(error);
    throw error;
  };
  return new Proxy({}, {
    get(_target, prop) {
      if (typeof prop === "symbol" || prop === "then" || prop === "toJSON") return undefined;
      return (..._args) => fail(String(prop));
    },
  });
}
