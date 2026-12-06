// workerd gives a `fromEnvironment` binding whose variable is unset the value null; on Cloudflare
// an unset var or secret is simply absent. The Workers test `env.X === undefined`, so every
// handler, RPC entrypoint, Durable Object and Workflow class sees env with null bindings removed.
const cleaned = new WeakMap();
export function cleanEnv(env) {
  if (env === null || typeof env !== "object") return env;
  let out = cleaned.get(env);
  if (!out) { out = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== null)); cleaned.set(env, out); }
  return out;
}

const HANDLERS = ["fetch", "scheduled", "queue", "email", "tail", "trace", "test"];
const isClass = (v) => typeof v === "function" && /^class[\s{]/.test(Function.prototype.toString.call(v));

export function wrapExport(value) {
  if (isClass(value)) {
    const Wrapped = class extends value { constructor(ctx, env, ...rest) { super(ctx, cleanEnv(env), ...rest); } };
    Object.defineProperty(Wrapped, "name", { value: value.name });
    return Wrapped;
  }
  if (value && typeof value === "object") {
    const handlers = {};
    for (const name of HANDLERS) if (typeof value[name] === "function")
      handlers[name] = (event, env, ctx) => value[name](event, cleanEnv(env), ctx);
    return handlers;
  }
  return value; // plain helper functions and constants pass through unchanged
}
