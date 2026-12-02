// No ink import here: test files force colour on before ink loads.
import { checkpointTiming } from "../src/timing.js";

// Most tests press a checkpoint key at once; the grace period has tests of its own.
checkpointTiming.graceMs = 0;
