// Compare two runs of the chatbot tester, question by question and model by model.
// Run = { site, at, models: string[], results: { question, model, passed }[] }

export function compareRuns(previous, current) {
  if (!previous) {
    return {
      message: `No earlier run for ${current.site}. This run is saved for next time.`,
      changes: [],
      added: [],
      removed: [],
    };
  }

  const key = (r) => JSON.stringify([r.question, r.model]);
  const before = new Map(previous.results.map((r) => [key(r), r.passed]));
  const changes = [];
  for (const r of current.results) {
    // Only a question on a model that both runs covered can have changed.
    if (!before.has(key(r))) continue;
    const was = before.get(key(r));
    if (!was && r.passed) changes.push({ question: r.question, model: r.model, change: 'fixed' });
    if (was && !r.passed) changes.push({ question: r.question, model: r.model, change: 'worse' });
  }

  const questions = (run) => [...new Set(run.results.map((r) => r.question))];
  const was = new Set(questions(previous));
  const now = new Set(questions(current));
  return {
    changes,
    added: [...now].filter((q) => !was.has(q)),
    removed: [...was].filter((q) => !now.has(q)),
  };
}
