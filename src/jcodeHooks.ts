import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import {
  AxiError,
  extractNpmShimScriptPath,
  resolvePortableHookCommand,
  shouldInstallHooksForNodeAxiExecPath,
  type PortableHookCommandContext,
} from "axi-sdk-js";

export const JCODE_HOOK_MARKER = "gh-axi";
const DEFAULT_BINARY_NAMES = [JCODE_HOOK_MARKER];
const DEFAULT_DIST_ENTRYPOINTS = [`dist/bin/${JCODE_HOOK_MARKER}.js`];

export interface JcodeHookSpec {
  marker: string;
  command: string;
}

export interface ResolveJcodeConfigPathOptions {
  jcodeHome?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

export interface InstallJcodeSessionStartHookOptions extends ResolveJcodeConfigPathOptions {
  marker?: string;
  command?: string;
  execPath?: string;
  binaryNames?: string[];
  distEntrypoints?: string[];
  shouldInstall?: (execPath: string) => boolean;
  onError?: (message: string) => void;
}

export interface InstallJcodeSessionStartHookResult {
  installed: boolean;
  changed: boolean;
  path: string;
  command?: string;
}

export function resolveJcodeConfigPath(
  options: ResolveJcodeConfigPathOptions = {},
): string {
  const env = options.env ?? process.env;
  const configuredHome = options.jcodeHome?.trim() || env["JCODE_HOME"]?.trim();
  if (configuredHome) {
    return join(configuredHome, "config.toml");
  }
  return join(options.homeDir ?? homedir(), ".jcode", "config.toml");
}

function formatTomlBasicString(value: string): string {
  return JSON.stringify(value);
}

/**
 * Jcode parses hook command lines shell-style (quotes and backslash escapes)
 * and executes the program directly. Keep plain commands (like `gh-axi` or
 * space-free paths) verbatim to match the other integrations, and quote paths
 * containing whitespace or shell-significant characters.
 */
export function formatJcodeHookCommand(command: string): string {
  if (!/[\s"'\\]/.test(command)) {
    return command;
  }
  const escaped = command.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${escaped}"`;
}

function splitShellWords(commandLine: string): string[] {
  const words: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < commandLine.length; i++) {
    const ch = commandLine[i];

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "\\" && i + 1 < commandLine.length) {
        i++;
        current += commandLine[i];
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }

    if (ch === "\\" && i + 1 < commandLine.length) {
      i++;
      current += commandLine[i];
      inToken = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        words.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (inToken) {
    words.push(current);
  }
  return words;
}

function isManagedJcodeHookCommand(
  entry: string,
  marker: string,
  command: string,
): boolean {
  if (entry === command) {
    return true;
  }
  const tokens = splitShellWords(entry.trim());
  if (tokens.length !== 1) {
    return false;
  }
  const normalized = tokens[0].replaceAll("\\", "/");
  const lowerFile = basename(normalized).toLowerCase();
  const lowerMarker = marker.toLowerCase();
  if (
    lowerFile === lowerMarker ||
    lowerFile === `${lowerMarker}.exe` ||
    lowerFile === `${lowerMarker}.cmd` ||
    lowerFile === `${lowerMarker}.bat`
  ) {
    return true;
  }
  return (
    normalized === `dist/bin/${marker}.js` ||
    normalized.endsWith(`/dist/bin/${marker}.js`)
  );
}

interface ParsedTomlString {
  value: string;
  end: number;
}

function parseBasicString(
  source: string,
  start: number,
  multiline: boolean,
): ParsedTomlString {
  const delimiterLen = multiline ? 3 : 1;
  let i = start + delimiterLen;
  if (multiline) {
    if (source[i] === "\r" && source[i + 1] === "\n") {
      i += 2;
    } else if (source[i] === "\n") {
      i += 1;
    }
  }

  let value = "";
  while (i < source.length) {
    const ch = source[i];
    if (multiline) {
      if (source.startsWith('"""', i)) {
        let quotes = 0;
        while (source[i + quotes] === '"') {
          quotes++;
        }
        if (quotes >= 3 && quotes <= 5) {
          value += '"'.repeat(quotes - 3);
          return { value, end: i + quotes };
        }
      }
    } else if (ch === '"') {
      return { value, end: i + 1 };
    } else if (ch === "\n" || ch === "\r") {
      throw new AxiError(
        "Unterminated string in Jcode config.toml",
        "VALIDATION_ERROR",
      );
    }

    if (ch === "\\") {
      i++;
      if (i >= source.length) {
        throw new AxiError(
          "Unterminated escape sequence in Jcode config.toml",
          "VALIDATION_ERROR",
        );
      }
      const esc = source[i];
      if (
        multiline &&
        (esc === " " || esc === "\t" || esc === "\r" || esc === "\n")
      ) {
        // Line-ending backslash trims trailing whitespace and newlines.
        while (
          i < source.length &&
          (source[i] === " " ||
            source[i] === "\t" ||
            source[i] === "\r" ||
            source[i] === "\n")
        ) {
          i++;
        }
        continue;
      }
      switch (esc) {
        case '"':
          value += '"';
          i++;
          break;
        case "\\":
          value += "\\";
          i++;
          break;
        case "b":
          value += "\b";
          i++;
          break;
        case "t":
          value += "\t";
          i++;
          break;
        case "n":
          value += "\n";
          i++;
          break;
        case "f":
          value += "\f";
          i++;
          break;
        case "r":
          value += "\r";
          i++;
          break;
        case "u": {
          const hex = source.slice(i + 1, i + 5);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
            throw new AxiError(
              "Invalid unicode escape in Jcode config.toml",
              "VALIDATION_ERROR",
            );
          }
          value += String.fromCodePoint(parseInt(hex, 16));
          i += 5;
          break;
        }
        case "U": {
          const hex = source.slice(i + 1, i + 9);
          if (!/^[0-9a-fA-F]{8}$/.test(hex)) {
            throw new AxiError(
              "Invalid unicode escape in Jcode config.toml",
              "VALIDATION_ERROR",
            );
          }
          value += String.fromCodePoint(parseInt(hex, 16));
          i += 9;
          break;
        }
        default:
          throw new AxiError(
            `Unsupported escape sequence \\${esc} in Jcode config.toml`,
            "VALIDATION_ERROR",
          );
      }
      continue;
    }

    value += ch;
    i++;
  }

  throw new AxiError(
    "Unterminated string in Jcode config.toml",
    "VALIDATION_ERROR",
  );
}

function parseLiteralString(
  source: string,
  start: number,
  multiline: boolean,
): ParsedTomlString {
  const delimiterLen = multiline ? 3 : 1;
  let i = start + delimiterLen;
  if (multiline) {
    if (source[i] === "\r" && source[i + 1] === "\n") {
      i += 2;
    } else if (source[i] === "\n") {
      i += 1;
    }
  }

  let value = "";
  while (i < source.length) {
    const ch = source[i];
    if (multiline) {
      if (source.startsWith("'''", i)) {
        let quotes = 0;
        while (source[i + quotes] === "'") {
          quotes++;
        }
        if (quotes >= 3 && quotes <= 5) {
          value += "'".repeat(quotes - 3);
          return { value, end: i + quotes };
        }
      }
    } else if (ch === "'") {
      return { value, end: i + 1 };
    } else if (ch === "\n" || ch === "\r") {
      throw new AxiError(
        "Unterminated literal string in Jcode config.toml",
        "VALIDATION_ERROR",
      );
    }
    value += ch;
    i++;
  }

  throw new AxiError(
    "Unterminated literal string in Jcode config.toml",
    "VALIDATION_ERROR",
  );
}

function parseTomlString(source: string, start: number): ParsedTomlString {
  if (source.startsWith('"""', start)) {
    return parseBasicString(source, start, true);
  }
  if (source[start] === '"') {
    return parseBasicString(source, start, false);
  }
  if (source.startsWith("'''", start)) {
    return parseLiteralString(source, start, true);
  }
  if (source[start] === "'") {
    return parseLiteralString(source, start, false);
  }
  throw new AxiError(
    "Expected string value in Jcode config.toml",
    "VALIDATION_ERROR",
  );
}

function skipHorizontalSpace(source: string, pos: number): number {
  while (pos < source.length && (source[pos] === " " || source[pos] === "\t")) {
    pos++;
  }
  return pos;
}

function skipComment(source: string, pos: number): number {
  if (source[pos] !== "#") {
    return pos;
  }
  while (pos < source.length && source[pos] !== "\n" && source[pos] !== "\r") {
    pos++;
  }
  return pos;
}

function skipWhitespaceAndComments(source: string, pos: number): number {
  while (pos < source.length) {
    const ch = source[pos];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      pos++;
    } else if (ch === "#") {
      pos = skipComment(source, pos);
    } else {
      break;
    }
  }
  return pos;
}

function skipToEndOfLine(source: string, pos: number): number {
  while (pos < source.length && source[pos] !== "\n" && source[pos] !== "\r") {
    pos++;
  }
  if (source[pos] === "\r" && source[pos + 1] === "\n") {
    return pos + 2;
  }
  if (source[pos] === "\n" || source[pos] === "\r") {
    return pos + 1;
  }
  return pos;
}

function parseKeySegment(
  source: string,
  pos: number,
): { key: string; end: number } | undefined {
  if (pos >= source.length) {
    return undefined;
  }
  if (source[pos] === '"' && !source.startsWith('"""', pos)) {
    const parsed = parseBasicString(source, pos, false);
    return { key: parsed.value, end: parsed.end };
  }
  if (source[pos] === "'" && !source.startsWith("'''", pos)) {
    const parsed = parseLiteralString(source, pos, false);
    return { key: parsed.value, end: parsed.end };
  }
  const start = pos;
  while (pos < source.length && /[A-Za-z0-9_-]/.test(source[pos])) {
    pos++;
  }
  if (pos === start) {
    return undefined;
  }
  return { key: source.slice(start, pos), end: pos };
}

function parseDottedKey(
  source: string,
  pos: number,
): { segments: string[]; end: number } | undefined {
  const segments: string[] = [];
  let cursor = skipHorizontalSpace(source, pos);
  const first = parseKeySegment(source, cursor);
  if (!first) {
    return undefined;
  }
  segments.push(first.key);
  cursor = skipHorizontalSpace(source, first.end);

  while (source[cursor] === ".") {
    cursor = skipHorizontalSpace(source, cursor + 1);
    const next = parseKeySegment(source, cursor);
    if (!next) {
      return undefined;
    }
    segments.push(next.key);
    cursor = skipHorizontalSpace(source, next.end);
  }

  return { segments, end: cursor };
}

function skipTomlValue(source: string, start: number): number {
  const ch = source[start];
  if (ch === '"' || ch === "'") {
    return parseTomlString(source, start).end;
  }
  if (ch === "[" || ch === "{") {
    let i = start;
    const stack: string[] = [];
    while (i < source.length) {
      const c = source[i];
      if (c === '"' || c === "'") {
        i = parseTomlString(source, i).end;
        continue;
      }
      if (c === "#") {
        i = skipComment(source, i);
        continue;
      }
      if (c === "[" || c === "{") {
        stack.push(c === "[" ? "]" : "}");
        i++;
        continue;
      }
      if (c === "]" || c === "}") {
        if (stack.length === 0 || stack[stack.length - 1] !== c) {
          return i + 1;
        }
        stack.pop();
        i++;
        if (stack.length === 0) {
          return i;
        }
        continue;
      }
      i++;
    }
    return i;
  }

  let i = start;
  while (
    i < source.length &&
    source[i] !== "#" &&
    source[i] !== "\n" &&
    source[i] !== "\r"
  ) {
    i++;
  }
  return i;
}

type ParsedSessionStartValue =
  | { kind: "string"; value: string; end: number }
  | {
      kind: "array";
      values: string[];
      end: number;
      multiline: boolean;
      itemIndent: string;
    };

function parseSessionStartValue(
  source: string,
  start: number,
): ParsedSessionStartValue {
  const ch = source[start];
  if (ch === '"' || ch === "'") {
    const parsed = parseTomlString(source, start);
    return { kind: "string", value: parsed.value, end: parsed.end };
  }

  if (ch === "[") {
    const values: string[] = [];
    let i = start + 1;
    let detectedIndent: string | undefined;

    while (i < source.length) {
      const beforeWs = i;
      i = skipWhitespaceAndComments(source, i);
      if (i >= source.length) {
        throw new AxiError(
          "Unterminated array in [hooks].session_start in Jcode config.toml",
          "VALIDATION_ERROR",
        );
      }
      if (source[i] === "]") {
        const end = i + 1;
        const raw = source.slice(start, end);
        return {
          kind: "array",
          values,
          end,
          multiline: raw.includes("\n"),
          itemIndent: detectedIndent ?? "  ",
        };
      }
      if (detectedIndent === undefined) {
        const gap = source.slice(beforeWs, i);
        const lastNewline = gap.lastIndexOf("\n");
        if (lastNewline >= 0) {
          const indentCandidate = gap.slice(lastNewline + 1);
          if (/^[ \t]+$/.test(indentCandidate)) {
            detectedIndent = indentCandidate;
          }
        }
      }
      if (source[i] !== '"' && source[i] !== "'") {
        throw new AxiError(
          "Invalid [hooks].session_start array entry in Jcode config.toml: expected strings",
          "VALIDATION_ERROR",
        );
      }
      const item = parseTomlString(source, i);
      values.push(item.value);
      i = skipWhitespaceAndComments(source, item.end);
      if (source[i] === ",") {
        i++;
        continue;
      }
      if (source[i] === "]") {
        const end = i + 1;
        const raw = source.slice(start, end);
        return {
          kind: "array",
          values,
          end,
          multiline: raw.includes("\n"),
          itemIndent: detectedIndent ?? "  ",
        };
      }
      throw new AxiError(
        "Malformed [hooks].session_start array in Jcode config.toml",
        "VALIDATION_ERROR",
      );
    }

    throw new AxiError(
      "Unterminated array in [hooks].session_start in Jcode config.toml",
      "VALIDATION_ERROR",
    );
  }

  throw new AxiError(
    "Invalid [hooks].session_start value in Jcode config.toml: expected a string or array of strings",
    "VALIDATION_ERROR",
  );
}

function formatTomlStringArray(
  values: string[],
  multiline: boolean,
  itemIndent: string,
  newline: string,
): string {
  if (!multiline) {
    return `[${values.map(formatTomlBasicString).join(", ")}]`;
  }
  const lines = values.map(
    (entry) => `${itemIndent}${formatTomlBasicString(entry)},`,
  );
  return `[${newline}${lines.join(newline)}${newline}]`;
}

function insertIntoHooksSection(
  content: string,
  sectionBodyStart: number,
  sectionEnd: number,
  assignmentLine: string,
  newline: string,
): string {
  const body = content.slice(sectionBodyStart, sectionEnd);
  let insertOffset = sectionBodyStart;
  let needsLeadingNewline = false;

  if (body.length === 0) {
    if (
      sectionBodyStart > 0 &&
      !content.slice(0, sectionBodyStart).endsWith("\n")
    ) {
      needsLeadingNewline = true;
    }
  } else {
    // Find the end of the last non-blank line inside [hooks] so we insert
    // right after existing hook entries and before any trailing blank lines.
    let offset = 0;
    let lastNonBlankEnd = -1;
    let lastNonBlankHadNewline = false;

    while (offset < body.length) {
      const nlIndex = body.indexOf("\n", offset);
      const lineEnd = nlIndex === -1 ? body.length : nlIndex + 1;
      const lineText = body.slice(offset, lineEnd);
      if (lineText.trim().length > 0) {
        lastNonBlankEnd = lineEnd;
        lastNonBlankHadNewline = nlIndex !== -1;
      }
      offset = lineEnd;
    }

    if (lastNonBlankEnd >= 0) {
      insertOffset = sectionBodyStart + lastNonBlankEnd;
      needsLeadingNewline = !lastNonBlankHadNewline;
    }
  }

  const prefix = needsLeadingNewline ? newline : "";
  return `${content.slice(0, insertOffset)}${prefix}${assignmentLine}${newline}${content.slice(insertOffset)}`;
}

/**
 * Pure, idempotent updater for Jcode's `config.toml` `[hooks].session_start`.
 * Preserves existing string or array hook entries, inline comments, line
 * endings, and all unrelated `[hooks]` keys and TOML sections.
 */
export function computeJcodeConfigUpdate(
  content: string,
  spec: JcodeHookSpec,
): [string, boolean] {
  const newline = content.includes("\r\n") ? "\r\n" : "\n";
  const assignmentLine = `session_start = ${formatTomlBasicString(spec.command)}`;

  if (content.trim().length === 0) {
    return [`[hooks]${newline}${assignmentLine}${newline}`, true];
  }

  let currentSection: string[] | null = null;
  let currentSectionIsArray = false;
  let hooksSectionBodyStart: number | null = null;
  let hooksSectionEnd: number | null = null;
  let lastRootHooksDottedLineEnd: number | null = null;
  let rootInlineHooksFound = false;
  let foundAssignment:
    | {
        valueStart: number;
        parsed: ParsedSessionStartValue;
      }
    | undefined;

  let pos = 0;
  while (pos < content.length) {
    const lineStart = pos;
    pos = skipHorizontalSpace(content, pos);

    if (pos >= content.length) {
      break;
    }
    if (content[pos] === "\r" || content[pos] === "\n") {
      pos = skipToEndOfLine(content, pos);
      continue;
    }
    if (content[pos] === "#") {
      pos = skipToEndOfLine(content, pos);
      continue;
    }

    // Table header: [section] or [[array_of_tables]]
    if (content[pos] === "[") {
      const isArrayTable = content[pos + 1] === "[";
      const keyStart = pos + (isArrayTable ? 2 : 1);
      const parsedHeader = parseDottedKey(content, keyStart);
      if (parsedHeader) {
        const closeToken = isArrayTable ? "]]" : "]";
        const closePos = skipHorizontalSpace(content, parsedHeader.end);
        if (content.startsWith(closeToken, closePos)) {
          const afterClose = skipHorizontalSpace(
            content,
            closePos + closeToken.length,
          );
          const trailingEnd = skipComment(content, afterClose);
          if (
            trailingEnd >= content.length ||
            content[trailingEnd] === "\n" ||
            content[trailingEnd] === "\r"
          ) {
            if (
              currentSection &&
              !currentSectionIsArray &&
              currentSection.length === 1 &&
              currentSection[0] === "hooks" &&
              hooksSectionEnd === null
            ) {
              hooksSectionEnd = lineStart;
            }
            currentSection = parsedHeader.segments;
            currentSectionIsArray = isArrayTable;
            pos = skipToEndOfLine(content, trailingEnd);
            if (
              !isArrayTable &&
              currentSection.length === 1 &&
              currentSection[0] === "hooks" &&
              hooksSectionBodyStart === null
            ) {
              hooksSectionBodyStart = pos;
            }
            continue;
          }
        }
      }
      pos = skipToEndOfLine(content, pos);
      continue;
    }

    // Key = value statement
    const parsedKey = parseDottedKey(content, pos);
    if (!parsedKey) {
      pos = skipToEndOfLine(content, pos);
      continue;
    }
    const eqPos = skipHorizontalSpace(content, parsedKey.end);
    if (content[eqPos] !== "=") {
      pos = skipToEndOfLine(content, eqPos);
      continue;
    }
    const valueStart = skipHorizontalSpace(content, eqPos + 1);

    const isInHooksTable =
      !currentSectionIsArray &&
      currentSection !== null &&
      currentSection.length === 1 &&
      currentSection[0] === "hooks";
    const isRoot = currentSection === null;

    const isSessionStartKey =
      (isInHooksTable &&
        parsedKey.segments.length === 1 &&
        parsedKey.segments[0] === "session_start") ||
      (isRoot &&
        parsedKey.segments.length === 2 &&
        parsedKey.segments[0] === "hooks" &&
        parsedKey.segments[1] === "session_start");

    if (isSessionStartKey) {
      const parsed = parseSessionStartValue(content, valueStart);
      foundAssignment = { valueStart, parsed };
      pos = skipToEndOfLine(content, parsed.end);
      continue;
    }

    if (
      isRoot &&
      parsedKey.segments.length === 1 &&
      parsedKey.segments[0] === "hooks" &&
      content[valueStart] === "{"
    ) {
      rootInlineHooksFound = true;
    }

    const valueEnd = skipTomlValue(content, valueStart);
    pos = skipToEndOfLine(content, valueEnd);
    if (
      isRoot &&
      parsedKey.segments.length >= 2 &&
      parsedKey.segments[0] === "hooks"
    ) {
      lastRootHooksDottedLineEnd = pos;
    }
  }

  if (foundAssignment) {
    const { valueStart, parsed } = foundAssignment;

    if (parsed.kind === "string") {
      if (parsed.value.trim().length === 0) {
        const replacement = formatTomlBasicString(spec.command);
        return [
          `${content.slice(0, valueStart)}${replacement}${content.slice(parsed.end)}`,
          true,
        ];
      }
      if (isManagedJcodeHookCommand(parsed.value, spec.marker, spec.command)) {
        if (parsed.value === spec.command) {
          return [content, false];
        }
        const replacement = formatTomlBasicString(spec.command);
        return [
          `${content.slice(0, valueStart)}${replacement}${content.slice(parsed.end)}`,
          true,
        ];
      }
      const replacement = formatTomlStringArray(
        [parsed.value, spec.command],
        false,
        "  ",
        newline,
      );
      return [
        `${content.slice(0, valueStart)}${replacement}${content.slice(parsed.end)}`,
        true,
      ];
    }

    // Existing array value
    let sawManaged = false;
    let arrayChanged = false;
    const nextEntries: string[] = [];

    for (const entry of parsed.values) {
      if (isManagedJcodeHookCommand(entry, spec.marker, spec.command)) {
        if (sawManaged) {
          arrayChanged = true;
          continue;
        }
        sawManaged = true;
        if (entry !== spec.command) {
          arrayChanged = true;
        }
        nextEntries.push(spec.command);
      } else {
        nextEntries.push(entry);
      }
    }

    if (!sawManaged) {
      nextEntries.push(spec.command);
      arrayChanged = true;
    }

    if (!arrayChanged) {
      return [content, false];
    }

    const replacement = formatTomlStringArray(
      nextEntries,
      parsed.multiline,
      parsed.itemIndent,
      newline,
    );
    return [
      `${content.slice(0, valueStart)}${replacement}${content.slice(parsed.end)}`,
      true,
    ];
  }

  if (hooksSectionBodyStart !== null) {
    const updated = insertIntoHooksSection(
      content,
      hooksSectionBodyStart,
      hooksSectionEnd ?? content.length,
      assignmentLine,
      newline,
    );
    return [updated, true];
  }

  if (lastRootHooksDottedLineEnd !== null) {
    const dottedLine = `hooks.${assignmentLine}`;
    const needsLeadingNewline =
      lastRootHooksDottedLineEnd > 0 &&
      !content.slice(0, lastRootHooksDottedLineEnd).endsWith("\n");
    const prefix = needsLeadingNewline ? newline : "";
    return [
      `${content.slice(0, lastRootHooksDottedLineEnd)}${prefix}${dottedLine}${newline}${content.slice(lastRootHooksDottedLineEnd)}`,
      true,
    ];
  }

  if (rootInlineHooksFound) {
    throw new AxiError(
      "Cannot update inline `hooks = { ... }` table in Jcode config.toml; use a `[hooks]` table section instead",
      "VALIDATION_ERROR",
    );
  }

  const separator = content.endsWith(`${newline}${newline}`)
    ? ""
    : content.endsWith(newline)
      ? newline
      : `${newline}${newline}`;

  return [
    `${content}${separator}[hooks]${newline}${assignmentLine}${newline}`,
    true,
  ];
}

function buildDefaultPortableCommandContext(): PortableHookCommandContext {
  const rawPath = process.env["PATH"] ?? process.env["Path"] ?? "";
  const pathEntries = rawPath.split(delimiter).filter(Boolean);
  const pathExtensions =
    process.platform === "win32"
      ? ["", ...(process.env["PATHEXT"] ?? ".COM;.EXE;.BAT;.CMD").split(";")]
      : [""];

  return {
    pathEntries,
    pathExtensions,
    resolveRealPath: (absolutePath) => {
      try {
        const stat = statSync(absolutePath);
        if (!stat.isFile()) {
          return undefined;
        }
        return realpathSync(absolutePath);
      } catch {
        return undefined;
      }
    },
    resolveShimTarget: (shimPath) => {
      try {
        const relative = extractNpmShimScriptPath(
          readFileSync(shimPath, "utf-8"),
        );
        if (!relative) {
          return undefined;
        }
        return realpathSync(resolve(dirname(shimPath), relative));
      } catch {
        return undefined;
      }
    },
  };
}

export function installJcodeSessionStartHook(
  options: InstallJcodeSessionStartHookOptions = {},
): InstallJcodeSessionStartHookResult {
  const marker = options.marker ?? JCODE_HOOK_MARKER;
  const configPath = resolveJcodeConfigPath(options);

  let command: string;
  if (options.command !== undefined) {
    if (options.shouldInstall) {
      const candidate = resolve(options.execPath ?? process.argv[1] ?? "");
      if (!candidate || !options.shouldInstall(candidate)) {
        return { installed: false, changed: false, path: configPath };
      }
    }
    command = formatJcodeHookCommand(options.command);
  } else {
    const rawExecPath = options.execPath ?? process.argv[1];
    if (!rawExecPath) {
      return { installed: false, changed: false, path: configPath };
    }
    const execPath = resolve(rawExecPath);
    const binaryNames = options.binaryNames ?? DEFAULT_BINARY_NAMES;
    const distEntrypoints = options.distEntrypoints ?? DEFAULT_DIST_ENTRYPOINTS;
    const shouldInstall =
      options.shouldInstall ??
      ((candidate: string) =>
        shouldInstallHooksForNodeAxiExecPath(candidate, {
          marker,
          binaryNames,
          distEntrypoints,
        }));
    if (!shouldInstall(execPath)) {
      return { installed: false, changed: false, path: configPath };
    }
    const portable = resolvePortableHookCommand(
      execPath,
      binaryNames,
      marker,
      buildDefaultPortableCommandContext(),
    );
    command = formatJcodeHookCommand(portable);
  }

  try {
    const current = existsSync(configPath)
      ? readFileSync(configPath, "utf-8")
      : "";
    const [updated, changed] = computeJcodeConfigUpdate(current, {
      marker,
      command,
    });
    if (changed) {
      mkdirSync(dirname(configPath), { recursive: true });
      writeFileSync(configPath, updated, "utf-8");
    }
    return { installed: true, changed, path: configPath, command };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (options.onError) {
      options.onError(`${configPath}: ${message}`);
      return { installed: false, changed: false, path: configPath, command };
    }
    if (error instanceof AxiError) {
      throw error;
    }
    throw new AxiError(
      `Failed to install Jcode hook at ${configPath}: ${message}`,
      "UNKNOWN",
    );
  }
}
