import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { allowsDemoData, APP_ENVS, deploymentLabel, resolveAppEnv } from "./app-env"

describe("resolveAppEnv", () => {
  it("is production for a production build that names no environment, and development otherwise", () => {
    assert.equal(resolveAppEnv({ NODE_ENV: "production" }), "production")
    assert.equal(resolveAppEnv({ NODE_ENV: "development" }), "development")
    assert.equal(resolveAppEnv({ NODE_ENV: "test" }), "development")
    assert.equal(resolveAppEnv({}), "development")
  })

  it("takes the environment a deployment names", () => {
    for (const name of APP_ENVS) assert.equal(resolveAppEnv({ APP_ENV: name, NODE_ENV: "production" }), name)
  })

  it("counts a name it doesn't know as production, the strictest", () => {
    assert.equal(resolveAppEnv({ APP_ENV: "prod", NODE_ENV: "development" }), "production")
    assert.equal(resolveAppEnv({ APP_ENV: "", NODE_ENV: "development" }), "production")
  })
})

describe("allowsDemoData", () => {
  it("never allows demo data in a production build, whatever APP_ENV says", () => {
    for (const APP_ENV of [undefined, ...APP_ENVS, "prod"]) assert.equal(allowsDemoData({ APP_ENV, NODE_ENV: "production" }), false, `APP_ENV=${APP_ENV}`)
  })

  it("never allows it where APP_ENV is production, or a name it doesn't know", () => {
    assert.equal(allowsDemoData({ APP_ENV: "production" }), false)
    assert.equal(allowsDemoData({ APP_ENV: "prod" }), false)
  })

  it("allows it on a developer's machine, and for a demo or staging database", () => {
    assert.equal(allowsDemoData({}), true)
    for (const APP_ENV of ["development", "staging", "demo"]) assert.equal(allowsDemoData({ APP_ENV, NODE_ENV: "development" }), true)
  })
})

describe("deploymentLabel", () => {
  it("labels the deployments that aren't production, and nothing else", () => {
    assert.equal(deploymentLabel("demo"), "Demo site")
    assert.equal(deploymentLabel("staging"), "Staging site")
    assert.equal(deploymentLabel("production"), null)
    assert.equal(deploymentLabel("development"), null)
  })
})
