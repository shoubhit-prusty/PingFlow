// Fault injection for reliability demos and tests.
//
// Set FAULT_CRASH_POINT=<name> and the process dies the moment it reaches
// maybeCrash('<name>'), exactly like a power cut or an OOM kill would.
// That lets us prove what happens at the most dangerous instant instead of
// hoping to hit it by chance. Always disabled in production.

export function maybeCrash(point) {
  if (process.env.NODE_ENV === 'production') return;
  if (process.env.FAULT_CRASH_POINT === point) {
    console.error(`[fault] simulated crash at "${point}"`);
    process.exit(137); // 137 = killed, what you'd see after an OOM kill
  }
}
