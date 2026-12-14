import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { APP_ENVS, deploymentLabel, resolveAppEnv } from "./app-env"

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

describe("deploymentLabel", () => {
  it("labels the deployments that aren't production, and nothing else", () => {
    assert.equal(deploymentLabel("demo"), "Demo site")
    assert.equal(deploymentLabel("staging"), "Staging site")
    assert.equal(deploymentLabel("production"), null)
    assert.equal(deploymentLabel("development"), null)
  })
})
