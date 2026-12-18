import { describe, expect, it } from "vitest";
import { languageIdOf } from "../code-editor";

/**
 * T5-FM-EDIT: the grammar picker is pure, so it is testable in the plain node
 * environment (the CM component itself needs a DOM and is covered by the
 * production build instead).
 */
describe("languageIdOf", () => {
  it("maps extensions to grammars", () => {
    expect(languageIdOf("package.json")).toBe("json");
    expect(languageIdOf("docker-compose.yml")).toBe("yaml");
    expect(languageIdOf("README.md")).toBe("markdown");
    expect(languageIdOf("app.py")).toBe("python");
    expect(languageIdOf("thing.mjs")).toBe("javascript");
    expect(languageIdOf("tsconfig.json")).toBe("json"); // extension precedence
    expect(languageIdOf("index.ts")).toBe("javascript"); // stream-highlighted superset
    expect(languageIdOf("run.sh")).toBe("shell");
    expect(languageIdOf("backup.service")).toBe("shell");
    expect(languageIdOf("sysctl.conf")).toBe("ini");
    expect(languageIdOf("app.config.toml")).toBe("toml");
    expect(languageIdOf("app.properties")).toBe("ini");
    expect(languageIdOf("page.html")).toBe("html");
    expect(languageIdOf("site.scss")).toBe("css");
  });

  it("extension wins over shebang when it maps", () => {
    expect(languageIdOf("script.py", "#!/bin/sh")).toBe("python");
  });

  it("falls back to the shebang when the extension does not map", () => {
    expect(languageIdOf("backup", "#!/usr/bin/env bash")).toBe("shell");
    expect(languageIdOf("worker", "#!/usr/bin/python3")).toBe("python");
    expect(languageIdOf("task", "#!powershell")).toBe("shell");
    expect(languageIdOf("run", "#!/usr/bin/env node")).toBe("javascript");
  });

  it("Dockerfile is shell; unknown is text", () => {
    expect(languageIdOf("Dockerfile")).toBe("shell");
    expect(languageIdOf("dockerfile.prod")).toBe("shell");
    expect(languageIdOf("Mystery.xyz")).toBe("text");
    expect(languageIdOf("noextension")).toBe("text");
  });

  it("path inputs only look at the basename", () => {
    expect(languageIdOf("etc/nginx/nginx.conf")).toBe("ini");
    expect(languageIdOf("etc/cron.d/nightly")).toBe("text");
  });
});
