import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { stateMachinesDoc } from "./workflow-doc"

describe("docs/architecture/state-machines.md", () => {
  it("matches the machines in lib/domain/workflow.ts (run `npm run docs:state-machines` to update it)", () => {
    const onDisk = readFileSync("docs/architecture/state-machines.md", "utf8").replace(/\r\n/g, "\n")
    assert.equal(onDisk, stateMachinesDoc())
  })
})
