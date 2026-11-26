import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  computeJcodeConfigUpdate,
  formatJcodeHookCommand,
  installJcodeSessionStartHook,
  resolveJcodeConfigPath,
} from "../../src/jcodeHooks.js";
import { SETUP_HELP, setupCommand } from "../../src/commands/setup.js";

const SPEC = { marker: "gh-axi", command: "gh-axi" };

describe("resolveJcodeConfigPath", () => {
  it("uses JCODE_HOME/config.toml when JCODE_HOME is set", () => {
    const path = resolveJcodeConfigPath({
      homeDir: "/home/alice",
      env: { JCODE_HOME: "/tmp/custom-jcode" },
    });
    expect(path).toBe(join("/tmp/custom-jcode", "config.toml"));
  });

  it("falls back to ~/.jcode/config.toml when JCODE_HOME is unset or blank", () => {
    expect(
      resolveJcodeConfigPath({
        homeDir: "/home/alice",
        env: {},
      }),
    ).toBe(join("/home/alice", ".jcode", "config.toml"));

    expect(
      resolveJcodeConfigPath({
        homeDir: "/home/alice",
        env: { JCODE_HOME: "   " },
      }),
    ).toBe(join("/home/alice", ".jcode", "config.toml"));
  });

  it("prefers explicit jcodeHome option over env JCODE_HOME", () => {
    const path = resolveJcodeConfigPath({
      jcodeHome: "/opt/jcode",
      homeDir: "/home/alice",
      env: { JCODE_HOME: "/tmp/env-jcode" },
    });
    expect(path).toBe(join("/opt/jcode", "config.toml"));
  });
});

describe("formatJcodeHookCommand", () => {
  it("keeps plain commands and space-free paths unchanged", () => {
    expect(formatJcodeHookCommand("gh-axi")).toBe("gh-axi");
    expect(formatJcodeHookCommand("/usr/local/bin/gh-axi")).toBe(
      "/usr/local/bin/gh-axi",
    );
  });

  it("quotes paths with spaces for Jcode shell-style parsing", () => {
    expect(
      formatJcodeHookCommand("/Users/Jane Doe/gh-axi/dist/bin/gh-axi.js"),
    ).toBe('"/Users/Jane Doe/gh-axi/dist/bin/gh-axi.js"');
  });
});

describe("computeJcodeConfigUpdate", () => {
  it("creates [hooks].session_start for an empty or whitespace config", () => {
    expect(computeJcodeConfigUpdate("", SPEC)).toEqual([
      '[hooks]\nsession_start = "gh-axi"\n',
      true,
    ]);
    expect(computeJcodeConfigUpdate("   \n\n", SPEC)).toEqual([
      '[hooks]\nsession_start = "gh-axi"\n',
      true,
    ]);
  });

  it("appends [hooks] without clobbering unrelated TOML sections and comments", () => {
    const input = [
      "# User Jcode config",
      'model = "claude-sonnet-4"',
      "",
      "[ambient]",
      "enabled = true",
      "",
      "[display]",
      'banner = """',
      "[hooks]",
      'session_start = "not-a-real-section"',
      '"""',
      "",
    ].join("\n");

    const [updated, changed] = computeJcodeConfigUpdate(input, SPEC);
    expect(changed).toBe(true);
    expect(updated).toBe(`${input}\n[hooks]\nsession_start = "gh-axi"\n`);
  });

  it("inserts session_start into an existing [hooks] section while preserving other hooks and later sections", () => {
    const input = [
      "[ambient]",
      "enabled = false",
      "",
      "[hooks]",
      'turn_end = "~/bin/jcode-turn-notify"',
      "pre_tool_timeout_ms = 5000",
      "",
      "[hooks.extra]",
      "debug = true",
      "",
      "[display]",
      "compact = true",
      "",
    ].join("\n");

    const [updated, changed] = computeJcodeConfigUpdate(input, SPEC);
    expect(changed).toBe(true);
    expect(updated).toBe(
      [
        "[ambient]",
        "enabled = false",
        "",
        "[hooks]",
        'turn_end = "~/bin/jcode-turn-notify"',
        "pre_tool_timeout_ms = 5000",
        'session_start = "gh-axi"',
        "",
        "[hooks.extra]",
        "debug = true",
        "",
        "[display]",
        "compact = true",
        "",
      ].join("\n"),
    );
  });

  it("replaces an empty session_start string while preserving inline comments", () => {
    const input = '[hooks]\nsession_start = "" # observer\n';
    const [updated, changed] = computeJcodeConfigUpdate(input, SPEC);
    expect(changed).toBe(true);
    expect(updated).toBe('[hooks]\nsession_start = "gh-axi" # observer\n');
  });

  it("merges into an existing string session_start and preserves inline comments", () => {
    const input =
      '[hooks]\nsession_start = "~/bin/jcode-event-log" # existing hook\n';
    const [updated, changed] = computeJcodeConfigUpdate(input, SPEC);
    expect(changed).toBe(true);
    expect(updated).toBe(
      '[hooks]\nsession_start = ["~/bin/jcode-event-log", "gh-axi"] # existing hook\n',
    );
  });

  it("merges into an existing single-quoted literal string session_start", () => {
    const input = "[hooks]\nsession_start = 'C:\\tools\\my-hook.exe'\n";
    const [updated, changed] = computeJcodeConfigUpdate(input, SPEC);
    expect(changed).toBe(true);
    expect(updated).toBe(
      '[hooks]\nsession_start = ["C:\\\\tools\\\\my-hook.exe", "gh-axi"]\n',
    );
  });

  it("merges into an existing single-line array session_start", () => {
    const input =
      '[hooks]\nsession_start = ["~/bin/one", "~/bin/two --tag [x] #keep"]\n';
    const [updated, changed] = computeJcodeConfigUpdate(input, SPEC);
    expect(changed).toBe(true);
    expect(updated).toBe(
      '[hooks]\nsession_start = ["~/bin/one", "~/bin/two --tag [x] #keep", "gh-axi"]\n',
    );
  });

  it("merges into an existing multi-line array session_start preserving layout", () => {
    const input = [
      "[hooks]",
      "session_start = [",
      '  "~/bin/one", # first hook',
      '  "~/bin/two",',
      "]",
      'turn_end = "~/bin/notify"',
      "",
    ].join("\n");

    const [updated, changed] = computeJcodeConfigUpdate(input, SPEC);
    expect(changed).toBe(true);
    expect(updated).toBe(
      [
        "[hooks]",
        "session_start = [",
        '  "~/bin/one",',
        '  "~/bin/two",',
        '  "gh-axi",',
        "]",
        'turn_end = "~/bin/notify"',
        "",
      ].join("\n"),
    );
  });

  it("merges into an empty array session_start", () => {
    const input = "[hooks]\nsession_start = []\n";
    const [updated, changed] = computeJcodeConfigUpdate(input, SPEC);
    expect(changed).toBe(true);
    expect(updated).toBe('[hooks]\nsession_start = ["gh-axi"]\n');
  });

  it("is idempotent on rerun for fresh, string-merged, and array-merged configs", () => {
    const cases = [
      "",
      '[hooks]\nsession_start = "~/bin/existing"\n',
      '[hooks]\nsession_start = ["~/bin/a", "~/bin/b"]\n',
      '[hooks]\nsession_start = [\n  "~/bin/a",\n  "gh-axi",\n]\n',
    ];

    for (const initial of cases) {
      const [first] = computeJcodeConfigUpdate(initial, SPEC);
      const [second, changedSecond] = computeJcodeConfigUpdate(first, SPEC);
      expect(changedSecond).toBe(false);
      expect(second).toBe(first);
    }
  });

  it("updates a stale managed gh-axi path in place and deduplicates managed entries", () => {
    const single = '[hooks]\nsession_start = "/old/path/dist/bin/gh-axi.js"\n';
    expect(computeJcodeConfigUpdate(single, SPEC)).toEqual([
      '[hooks]\nsession_start = "gh-axi"\n',
      true,
    ]);

    const arr =
      '[hooks]\nsession_start = ["~/bin/a", "/old/dist/bin/gh-axi.js", "/usr/bin/gh-axi"]\n';
    expect(computeJcodeConfigUpdate(arr, SPEC)).toEqual([
      '[hooks]\nsession_start = ["~/bin/a", "gh-axi"]\n',
      true,
    ]);
  });

  it("does not clobber unrelated user commands that merely mention gh-axi", () => {
    const input =
      '[hooks]\nsession_start = ["~/bin/my-gh-axi-wrapper", "gh-axi issue list"]\n';
    const [updated, changed] = computeJcodeConfigUpdate(input, SPEC);
    expect(changed).toBe(true);
    expect(updated).toBe(
      '[hooks]\nsession_start = ["~/bin/my-gh-axi-wrapper", "gh-axi issue list", "gh-axi"]\n',
    );
  });

  it("handles root-level dotted hooks keys cleanly without creating a conflicting [hooks] table", () => {
    const dottedExisting = 'hooks.session_start = "~/bin/a"\n';
    expect(computeJcodeConfigUpdate(dottedExisting, SPEC)).toEqual([
      'hooks.session_start = ["~/bin/a", "gh-axi"]\n',
      true,
    ]);

    const dottedSibling =
      'hooks.turn_end = "~/bin/notify"\n\n[display]\ncompact = true\n';
    expect(computeJcodeConfigUpdate(dottedSibling, SPEC)).toEqual([
      'hooks.turn_end = "~/bin/notify"\nhooks.session_start = "gh-axi"\n\n[display]\ncompact = true\n',
      true,
    ]);
  });

  it("preserves CRLF line endings", () => {
    const input = "[display]\r\ncompact = true\r\n";
    const [updated, changed] = computeJcodeConfigUpdate(input, SPEC);
    expect(changed).toBe(true);
    expect(updated).toBe(
      '[display]\r\ncompact = true\r\n\r\n[hooks]\r\nsession_start = "gh-axi"\r\n',
    );
  });

  it("rejects non-string session_start values and inline hooks tables", () => {
    expect(() =>
      computeJcodeConfigUpdate("[hooks]\nsession_start = 123\n", SPEC),
    ).toThrow(/expected a string or array of strings/);

    expect(() =>
      computeJcodeConfigUpdate('hooks = { turn_end = "~/bin/a" }\n', SPEC),
    ).toThrow(/inline `hooks = \{ \.\.\. \}`/);
  });
});

describe("installJcodeSessionStartHook", () => {
  let rootDir: string;
  let originalPath: string | undefined;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "gh-axi-jcode-hooks-"));
    originalPath = process.env["PATH"];
  });

  afterEach(() => {
    if (originalPath === undefined) {
      delete process.env["PATH"];
    } else {
      process.env["PATH"] = originalPath;
    }
    rmSync(rootDir, { recursive: true, force: true });
  });

  it("creates $JCODE_HOME/config.toml on a fresh home and is idempotent on rerun", () => {
    const jcodeHome = join(rootDir, "jcode-home");
    const first = installJcodeSessionStartHook({
      jcodeHome,
      command: "gh-axi",
    });

    expect(first).toEqual({
      installed: true,
      changed: true,
      path: join(jcodeHome, "config.toml"),
      command: "gh-axi",
    });
    expect(readFileSync(first.path, "utf-8")).toBe(
      '[hooks]\nsession_start = "gh-axi"\n',
    );

    const second = installJcodeSessionStartHook({
      jcodeHome,
      command: "gh-axi",
    });
    expect(second).toEqual({
      installed: true,
      changed: false,
      path: join(jcodeHome, "config.toml"),
      command: "gh-axi",
    });
  });

  it("resolves portable `gh-axi` command when PATH points to the same binary", () => {
    const jcodeHome = join(rootDir, "jcode-home");
    const binDir = join(rootDir, "bin");
    const distDir = join(rootDir, "pkg", "gh-axi", "dist", "bin");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(distDir, { recursive: true });

    const entrypoint = join(distDir, "gh-axi.js");
    writeFileSync(entrypoint, "#!/usr/bin/env node\n", "utf-8");
    symlinkSync(entrypoint, join(binDir, "gh-axi"));
    process.env["PATH"] = `${binDir}${delimiter}${originalPath ?? ""}`;

    const result = installJcodeSessionStartHook({
      jcodeHome,
      execPath: entrypoint,
    });

    expect(result.installed).toBe(true);
    expect(result.command).toBe("gh-axi");
    expect(readFileSync(result.path, "utf-8")).toBe(
      '[hooks]\nsession_start = "gh-axi"\n',
    );
  });

  it("falls back to execPath when gh-axi is not on PATH", () => {
    const jcodeHome = join(rootDir, "jcode-home");
    const distDir = join(rootDir, "pkg", "gh-axi", "dist", "bin");
    mkdirSync(distDir, { recursive: true });
    const entrypoint = join(distDir, "gh-axi.js");
    writeFileSync(entrypoint, "#!/usr/bin/env node\n", "utf-8");
    process.env["PATH"] = "";

    const result = installJcodeSessionStartHook({
      jcodeHome,
      execPath: entrypoint,
    });

    expect(result.installed).toBe(true);
    expect(result.command).toBe(entrypoint);
    expect(readFileSync(result.path, "utf-8")).toBe(
      `[hooks]\nsession_start = ${JSON.stringify(entrypoint)}\n`,
    );
  });

  it("skips installing for non-entrypoint dev/test scripts", () => {
    const jcodeHome = join(rootDir, "jcode-home");
    const result = installJcodeSessionStartHook({
      jcodeHome,
      execPath: join(rootDir, "bin", "gh-axi.ts"),
    });

    expect(result.installed).toBe(false);
    expect(result.changed).toBe(false);
    expect(existsSync(result.path)).toBe(false);
  });

  it("routes errors to onError when provided", () => {
    const jcodeHome = join(rootDir, "jcode-home");
    mkdirSync(jcodeHome, { recursive: true });
    writeFileSync(
      join(jcodeHome, "config.toml"),
      "[hooks]\nsession_start = 42\n",
      "utf-8",
    );

    const onError = vi.fn();
    const result = installJcodeSessionStartHook({
      jcodeHome,
      command: "gh-axi",
      onError,
    });

    expect(result.installed).toBe(false);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toContain("config.toml");
  });
});

describe("SETUP_HELP and setupCommand validation", () => {
  it("documents all supported integrations including Jcode", () => {
    expect(SETUP_HELP).toContain("Claude Code");
    expect(SETUP_HELP).toContain("Codex");
    expect(SETUP_HELP).toContain("OpenCode");
    expect(SETUP_HELP).toContain("Jcode");
  });

  it("rejects unknown setup actions with a validation error", async () => {
    await expect(setupCommand(["invalid"])).rejects.toThrow(
      /Unknown setup action/,
    );
    await expect(setupCommand([])).rejects.toThrow(/Unknown setup action/);
  });
});
