// Placeholder for a Cloudflare platform binding (R2, queue, workflow, email, Stream, Durable
// Object) that stream C has not yet replaced on K3s. The binding exists, so feature checks
// still see it, but any use throws a clear error instead of silently doing nothing.
export default function makePlatformStub(env) {
  const fail = (method) => {
    throw new Error(`${env.kind} binding ${env.binding} is not available on the K3s runtime yet (stream C); called ${method}()`);
  };
  return new Proxy({}, {
    get(_target, prop) {
      if (typeof prop === "symbol" || prop === "then" || prop === "toJSON") return undefined;
      return (..._args) => fail(String(prop));
    },
  });
}
