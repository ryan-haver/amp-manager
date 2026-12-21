import { it } from "vitest";
import { newScoreSchedule, scoreCase, scoreCases, scoreEvidence } from "./lab-score-fixtures.js";
import { scoreRecovery } from "./lab-score-recovery.js";

it("requires independent score, task, game and recovery evidence on both managers", scoreEvidence);

it.each(scoreCases)("proves a fresh scheduled score response and restoration (%s)", async fault => {
  await scoreCase(fault);
});

it.each([
  ["A", ""], ["B", ""], ["A", "lost-run"], ["B", "wrong"], ["A", "journal"], ["A", "not-ready"],
] as const)("restores the original after a scheduled read on %s (%s)", async (slot, fault) => {
  await scoreRecovery(newScoreSchedule, slot, fault);
});
