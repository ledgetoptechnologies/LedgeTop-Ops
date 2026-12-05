// Preload (node --import) for scripts/skew-regression.sh: shifts this process's clock by SKEW_MS against the rqlite nodes.
const real = Date.now.bind(Date), skew = Number(process.env.SKEW_MS);
if (!Number.isFinite(skew)) throw new Error("skew-clock.mjs: SKEW_MS must be a number");
Date.now = () => real() + skew;
process.stderr.write(`skew-clock: Date.now shifted by ${skew} ms in pid ${process.pid}\n`);
