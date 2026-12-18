/** Child process for the interruption test: drains the Excel sync queue until it is killed. */
import { drainQueue } from '../services/excelSync/worker.js';

drainQueue(5)
  .then(() => process.exit(0))
  .catch(() => process.exit(1));
