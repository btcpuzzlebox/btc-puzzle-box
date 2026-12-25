// The puzzles this app has a claim of. A claim spends the prize, so the solved watch (solved-watch.js) must not report
// that spend as someone else's. The page adds the ones it starts itself; the main process knows the rest (claim:ours):
// a claim still in progress, one a pool accepted, one the user stopped.
export const createOwnClaims = ({ api, log = () => {} } = {}) => {
  const puzzles = new Set();
  const add = (n) => { if (Number.isInteger(n)) puzzles.add(n); };
  return {
    add,
    has: (n) => puzzles.has(n),
    async load() {
      try { for (const n of await api.claimOurs()) add(n); }
      catch (e) { log(`the puzzles with a claim of this app could not be read: ${e && e.message ? e.message : e}`); }
    },
  };
};
