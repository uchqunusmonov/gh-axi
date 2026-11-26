import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const cli = join(repoRoot, "dist/bin/gh-axi.js");

describe("compiled setup hooks", () => {
  let rootDir: string;
  let fakeHome: string;
  let jcodeHome: string;
  let binDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "gh-axi-setup-hooks-"));
    fakeHome = join(rootDir, "home");
    jcodeHome = join(rootDir, "jcode-home");
    binDir = join(rootDir, "bin");
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    symlinkSync(cli, join(binDir, "gh-axi"));
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  function runSetup(args: string[], extraEnv: Record<string, string> = {}) {
    return spawnSync(process.execPath, [cli, "setup", ...args], {
      cwd: rootDir,
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        JCODE_HOME: jcodeHome,
        PATH: `${binDir}${delimiter}${process.env["PATH"] ?? ""}`,
        ...extraEnv,
      },
    });
  }

  it("prints Jcode in setup --help", () => {
    const result = runSetup(["--help"]);
    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(result.stdout).toContain("Claude Code, Codex, OpenCode, Jcode");
  });

  it("installs a fresh Jcode config.toml matching the other integrations and is idempotent on rerun", () => {
    const first = runSetup(["hooks"]);
    expect(first.status, first.stderr || first.stdout).toBe(0);
    expect(first.stdout).toContain("status: installed");
    expect(first.stdout).toContain(
      "integrations: Claude Code, Codex, OpenCode, Jcode",
    );

    const jcodeConfigPath = join(jcodeHome, "config.toml");
    const jcodeConfig = readFileSync(jcodeConfigPath, "utf8");
    expect(jcodeConfig).toBe('[hooks]\nsession_start = "gh-axi"\n');

    // Verify Claude Code received the exact same portable command
    const claudeSettings = JSON.parse(
      readFileSync(join(fakeHome, ".claude", "settings.json"), "utf8"),
    ) as {
      hooks?: { SessionStart?: Array<{ hooks?: Array<{ command?: string }> }> };
    };
    const claudeCmd =
      claudeSettings.hooks?.SessionStart?.[0]?.hooks?.[0]?.command;
    expect(claudeCmd).toBe("gh-axi");

    // Rerun is idempotent
    const second = runSetup(["hooks"]);
    expect(second.status, second.stderr || second.stdout).toBe(0);
    expect(readFileSync(jcodeConfigPath, "utf8")).toBe(jcodeConfig);
  });

  it("merges into existing string and array session_start while preserving unrelated TOML sections", () => {
    mkdirSync(jcodeHome, { recursive: true });
    const jcodeConfigPath = join(jcodeHome, "config.toml");

    writeFileSync(
      jcodeConfigPath,
      [
        'model = "claude-sonnet-4"',
        "",
        "[hooks]",
        'turn_end = "~/bin/notify"',
        'session_start = "~/bin/existing-hook"',
        "",
        "[display]",
        "compact = true",
        "",
      ].join("\n"),
      "utf8",
    );

    const first = runSetup(["hooks"]);
    expect(first.status, first.stderr || first.stdout).toBe(0);
    const afterStringMerge = readFileSync(jcodeConfigPath, "utf8");
    expect(afterStringMerge).toBe(
      [
        'model = "claude-sonnet-4"',
        "",
        "[hooks]",
        'turn_end = "~/bin/notify"',
        'session_start = ["~/bin/existing-hook", "gh-axi"]',
        "",
        "[display]",
        "compact = true",
        "",
      ].join("\n"),
    );

    // Rerun leaves merged array untouched
    const second = runSetup(["hooks"]);
    expect(second.status, second.stderr || second.stdout).toBe(0);
    expect(readFileSync(jcodeConfigPath, "utf8")).toBe(afterStringMerge);

    // Existing array gets appended cleanly and stays idempotent
    writeFileSync(
      jcodeConfigPath,
      [
        "[hooks]",
        'session_start = ["~/bin/first", "~/bin/second"]',
        "",
        "[ambient]",
        "enabled = true",
        "",
      ].join("\n"),
      "utf8",
    );
    const afterArray = runSetup(["hooks"]);
    expect(afterArray.status, afterArray.stderr || afterArray.stdout).toBe(0);
    const mergedArray = readFileSync(jcodeConfigPath, "utf8");
    expect(mergedArray).toBe(
      [
        "[hooks]",
        'session_start = ["~/bin/first", "~/bin/second", "gh-axi"]',
        "",
        "[ambient]",
        "enabled = true",
        "",
      ].join("\n"),
    );
    const afterArrayRerun = runSetup(["hooks"]);
    expect(
      afterArrayRerun.status,
      afterArrayRerun.stderr || afterArrayRerun.stdout,
    ).toBe(0);
    expect(readFileSync(jcodeConfigPath, "utf8")).toBe(mergedArray);
  });

  it("defaults to ~/.jcode/config.toml when JCODE_HOME is unset", () => {
    const result = runSetup(["hooks"], { JCODE_HOME: "" });
    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(readFileSync(join(fakeHome, ".jcode", "config.toml"), "utf8")).toBe(
      '[hooks]\nsession_start = "gh-axi"\n',
    );
  });
});
