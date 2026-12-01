import { Box } from "ink";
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
  planTasks,
}: {
  /** Set for a `propose_plan` (#52). */ planTasks?: number;
}) {
  const question =
    planTasks === undefined
      ? "Run the task above as a gated task? Type y (or go ahead) and Enter; n to skip."
      : `Approve the plan above: ${planTasks} gated task${planTasks === 1 ? "" : "s"}, run without pausing, then a whole-branch review? Type y and Enter to approve, n to skip.`;
  return <ConfirmCard question={question} />;
}

/**
 * One bordered question about what is printed above it. It is answered by a whole line typed
 * into the input box (`confirmWord`), never by a single keypress: a stray "n" in a typed word
 * once declined a run.
 */
export function ConfirmCard({ question }: { question: string }) {
  const cols = useColumns();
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
