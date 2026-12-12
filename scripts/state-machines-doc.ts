/** Rewrites docs/architecture/state-machines.md from lib/domain/workflow.ts. Usage: npm run docs:state-machines */
import { writeFileSync } from "node:fs"
import { stateMachinesDoc } from "../lib/domain/workflow-doc"

writeFileSync("docs/architecture/state-machines.md", stateMachinesDoc())
console.info("Wrote docs/architecture/state-machines.md")
