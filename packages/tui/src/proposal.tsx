import { Box, useInput } from "ink";
import { useRef } from "react";
import { fit } from "./fit.js";
import { Safe } from "./safe.js";
import { theme } from "./theme.js";
import { useColumns } from "./use-columns.js";

/**
 * The chat agent's `propose_run`: asks once about the task printed just above it in the
 * transcript (a `proposal` entry). `y` accepts, `n` dismisses. One line, whatever the task's
 * length, so the live region always fits the terminal.
 */
export function ProposalCard({
  onAnswer,
  planTasks,
}: {
  onAnswer: (run: boolean) => void;
  /** Set for a `propose_plan`: its task count (design decision #52). */
  planTasks?: number;
}) {
  const question =
    planTasks === undefined
      ? "Run the task above as a gated task? [y/n]"
      : `Approve the plan above: ${planTasks} gated task${planTasks === 1 ? "" : "s"}, run without pausing, then a whole-branch review? [y/n]`;
  return <ConfirmCard question={question} onAnswer={onAnswer} />;
}

/** One bordered question about what is printed above it; `y` or `n`, answered once. */
export function ConfirmCard({
  question,
  onAnswer,
}: {
  question: string;
  onAnswer: (yes: boolean) => void;
}) {
  const cols = useColumns();
  const done = useRef(false);
  useInput((input) => {
    if (done.current || (input !== "y" && input !== "n")) return;
    done.current = true;
    onAnswer(input === "y");
  });
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={theme.busy}>
      <Safe wrap="truncate" color={theme.busy}>
        {fit(question, Math.max(1, cols - 2))}
      </Safe>
    </Box>
  );
}

/** A run's clarification questions; the answers are typed into the input box, one per question. */
export function ClarifyPanel({ questions, index }: { questions: string[]; index: number }) {
  const cols = useColumns();
  return (
    <Box flexDirection="column">
      <Safe wrap="truncate" color={theme.busy}>
        {fit("The run needs answers before it can continue:", cols)}
      </Safe>
      {questions.map((q, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list of one prompt
        <Safe key={i} color={i === index ? undefined : theme.dim}>
          {`${i + 1}. ${q}`}
        </Safe>
      ))}
      <Safe wrap="truncate" color={theme.dim}>
        {fit(
          `answer ${Math.min(index + 1, questions.length)}/${questions.length}, or /skip to decline`,
          cols,
        )}
      </Safe>
    </Box>
  );
}
