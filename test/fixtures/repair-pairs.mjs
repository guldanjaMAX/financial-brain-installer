export function syntheticPair(id, mode = "works") {
  const state = { fault: false, revision: 0, calls: 0 };
  return {
    state,
    pair: {
      id, variant: "synthetic", reasons: ["fixture"],
      found: "A synthetic fault is present.",
      question: "May I fix the synthetic fault?",
      change: "The synthetic fault will be reset.",
      sentences: {
        fixed: "The fault is fixed.",
        not_fixed: "The fault remains.",
        no_change: "The state moved.",
        rolled_back: "The change was restored.",
      },
      detect({ now }) {
        return {
          status: state.unknown ? "unknown" : state.fault ? "problem_found" : "ok",
          reason_code: "fixture",
          evidence: { revision: state.revision },
          display: { age: Math.floor(now / 60_000) },
        };
      },
      async fix({ actions }) {
        state.calls++;
        if (mode === "guard") {
          await actions.guarded();
          await actions.lockTaking();
        }
        if (state.noChange) return { no_change: true };
        if (state.restore) throw Object.assign(new Error(), { rolled_back: true });
        if (mode === "works") state.fault = false;
      },
    },
  };
}
