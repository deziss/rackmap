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

  it("Dockerfile is its own grammar; unknown is text", () => {
    expect(languageIdOf("Dockerfile")).toBe("dockerfile");
    expect(languageIdOf("dockerfile.prod")).toBe("dockerfile");
    expect(languageIdOf("app.Dockerfile")).toBe("dockerfile");
    expect(languageIdOf("Mystery.xyz")).toBe("text");
    expect(languageIdOf("noextension")).toBe("text");
  });

  it("ops config formats get real grammars", () => {
    expect(languageIdOf("etc/nginx/nginx.conf")).toBe("nginx");
    expect(languageIdOf("conf.d/upstream.conf")).toBe("ini"); // non-nginx .conf stays ini
    expect(languageIdOf("sites-available/apache2")).toBe("ini");
    expect(languageIdOf(".env")).toBe("shell");
    expect(languageIdOf("deploy.pl")).toBe("perl");
    expect(languageIdOf("script.rb")).toBe("ruby");
    expect(languageIdOf("index.php")).toBe("html"); // no php grammar shipped; markup highlighting wins
    expect(languageIdOf("dump.sql")).toBe("sql");
    expect(languageIdOf("icon.svg")).toBe("xml");
    expect(languageIdOf("wake-on-lan.conf")).toBe("ini");
  });

  it("path inputs only look at the basename", () => {
    expect(languageIdOf("etc/cron.d/nightly")).toBe("text");
  });
});
