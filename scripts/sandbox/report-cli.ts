/**
 * `corepack pnpm sandbox:report` — print what runs.jsonl says. See README.md.
 */
import { DEFAULT_OUT } from "./runner.js";
import { REPORT_USAGE, parseReportArgs, reportText } from "./report.js";

try {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(REPORT_USAGE);
  } else {
    const options = parseReportArgs(argv);
    process.stdout.write(reportText(options.out ?? DEFAULT_OUT, options.filter, options.json));
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
