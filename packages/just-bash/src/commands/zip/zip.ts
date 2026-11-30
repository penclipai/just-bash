/**
 * zip - package and compress (archive) files into PKZIP archives
 */

import { BoundedStringBuilder } from "../../bounded-builder.js";
import { decodeBytesToUtf8 } from "../../encoding.js";
import type { ResourceLease } from "../../execution-scope.js";
import { rethrowFatalExecutionError } from "../../fatal-execution-error.js";
import type { FsStat } from "../../fs/interface.js";
import { sanitizeErrorMessage } from "../../fs/sanitize-error.js";
import { FileTraversalBudget, traverseFileTree } from "../../fs/traversal.js";
import {
  ExecutionAbortedError,
  ExecutionLimitError,
} from "../../interpreter/errors.js";
import type {
  ExecResult,
  RuntimeCommand,
  RuntimeCommandContext,
} from "../../types.js";
import { readStdin } from "../../utils/read-stdin.js";
import type { CommandFuzzInfo } from "../fuzz-flags-types.js";
import { hasHelpFlag, showHelp } from "../help.js";
import {
  buildZipArchive,
  decodeDosDateTime,
  encodeDosDateTime,
  parseZipArchive,
  ZIP_METHOD_STORE,
  type ZipBuildItem,
  type ZipCreateEntry,
  type ZipLimits,
  type ZipParsedEntry,
} from "./zip-format.js";
import { matchesAnyZipPattern, normalizeZipMemberName } from "./zip-glob.js";

const zipHelp = {
  name: "zip",
  summary: "package and compress files into a ZIP archive",
  usage: "zip [OPTION]... ARCHIVE [FILE]...",
  description: [
    "Create or update a PKZIP archive with files and directories.",
    "Appends .zip to ARCHIVE if no extension is present and the file does not exist.",
  ],
  options: [
    "-q, --quiet          quiet operation",
    "-r, --recurse-paths  travel the directory structure recursively",
    "-j, --junk-paths     store just the name of a saved file (no directory paths)",
    "-u, --update         update existing entries if newer and add new entries",
    "-0                   store only (no compression)",
    "-1..-9               compression level (1=fast, 6=default, 9=best)",
    "-x PATTERN...        exclude files matching PATTERN",
    "-@                   read input file paths from standard input",
    "-h, --help           display this help and exit",
  ],
  examples: [
    "zip archive.zip file1.txt file2.txt   Create archive from files",
    "zip -r archive.zip dir/               Recursively archive directory",
    "zip -rj archive.zip dir/              Archive files without directory paths",
    "zip -r archive.zip dir/ -x '*.log'    Exclude matching files",
    "zip -u archive.zip dir/               Update changed or new files",
  ],
};

interface ZipOptions {
  quiet: boolean;
  recursive: boolean;
  junkPaths: boolean;
  update: boolean;
  level: number;
  readFromStdin: boolean;
  excludes: string[];
}

type ParseZipArgsResult =
  | { ok: true; options: ZipOptions; positional: string[] }
  | { ok: false; error: ExecResult };

function invalidArgs(detail: string): ExecResult {
  return {
    stdout: "",
    stderr: `zip error: Invalid command arguments (${detail})\n`,
    exitCode: 16,
  };
}

function parseZipArgs(args: string[]): ParseZipArgsResult {
  const options: ZipOptions = {
    quiet: false,
    recursive: false,
    junkPaths: false,
    update: false,
    level: 6,
    readFromStdin: false,
    excludes: [],
  };
  const positional: string[] = [];
  let endOfOptions = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (endOfOptions) {
      positional.push(arg);
      continue;
    }

    if (arg === "--") {
      endOfOptions = true;
      continue;
    }

    if (arg === "@") {
      continue;
    }

    if (arg === "--quiet") {
      options.quiet = true;
      continue;
    }
    if (arg === "--recurse-paths") {
      options.recursive = true;
      continue;
    }
    if (arg === "--junk-paths") {
      options.junkPaths = true;
      continue;
    }
    if (arg === "--update") {
      options.update = true;
      continue;
    }
    if (arg === "--exclude") {
      const next = args[++i];
      if (next === undefined) {
        return {
          ok: false,
          error: invalidArgs("missing pattern for --exclude"),
        };
      }
      options.excludes.push(next);
      continue;
    }
    if (arg.startsWith("--exclude=")) {
      const pat = arg.slice("--exclude=".length);
      if (pat.length === 0) {
        return {
          ok: false,
          error: invalidArgs("missing pattern for --exclude"),
        };
      }
      options.excludes.push(pat);
      continue;
    }
    if (arg.startsWith("--")) {
      return {
        ok: false,
        error: invalidArgs(`no such option: ${arg}`),
      };
    }

    if (arg.startsWith("-") && arg.length > 1) {
      for (let j = 1; j < arg.length; j++) {
        const ch = arg[j];
        if (ch === "q") {
          options.quiet = true;
        } else if (ch === "r") {
          options.recursive = true;
        } else if (ch === "j") {
          options.junkPaths = true;
        } else if (ch === "u") {
          options.update = true;
        } else if (ch === "@") {
          options.readFromStdin = true;
        } else if (ch >= "0" && ch <= "9") {
          options.level = Number.parseInt(ch, 10);
        } else if (ch === "x") {
          const rest = arg.slice(j + 1);
          if (rest.length > 0) {
            options.excludes.push(rest);
          } else if (positional.length >= 2) {
            // Info-ZIP style: `-x pat1 pat2 ...` after archive and input paths.
            let added = 0;
            while (i + 1 < args.length) {
              const peek = args[i + 1];
              if (peek === "@") {
                i++;
                break;
              }
              if (peek === "--" || (peek.startsWith("-") && peek.length > 1)) {
                break;
              }
              options.excludes.push(args[++i]);
              added++;
            }
            if (added === 0) {
              return {
                ok: false,
                error: invalidArgs("missing pattern for -x"),
              };
            }
          } else {
            const next = args[++i];
            if (next === undefined) {
              return {
                ok: false,
                error: invalidArgs("missing pattern for -x"),
              };
            }
            options.excludes.push(next);
          }
          break;
        } else {
          return {
            ok: false,
            error: invalidArgs(`no such option: -${ch}`),
          };
        }
      }
      continue;
    }

    positional.push(arg);
  }

  return { ok: true, options, positional };
}

function zipLimits(ctx: RuntimeCommandContext): ZipLimits {
  return {
    maxArchiveSize: ctx.limits.maxArchiveBytes,
    maxCompressedSize: ctx.limits.maxArchiveCompressedBytes,
    maxEntrySize: ctx.limits.maxArchiveEntryBytes,
    maxEntries: ctx.limits.maxArchiveEntries,
    signal: ctx.signal,
    executionScope: ctx.executionScope,
  };
}

function hasExtension(rawPath: string): boolean {
  const slash = rawPath.lastIndexOf("/");
  const base = slash >= 0 ? rawPath.slice(slash + 1) : rawPath;
  return base.indexOf(".", 1) !== -1;
}

async function resolveArchiveTarget(
  ctx: RuntimeCommandContext,
  rawArchive: string,
): Promise<{ displayName: string; fullPath: string; exists: boolean }> {
  const exactPath = ctx.fs.resolvePath(ctx.cwd, rawArchive);
  try {
    const st = await ctx.fs.stat(exactPath);
    if (!st.isDirectory) {
      return { displayName: rawArchive, fullPath: exactPath, exists: true };
    }
  } catch (error) {
    rethrowFatalExecutionError(error);
  }

  const withZipDisplay = `${rawArchive}.zip`;
  const withZipPath = ctx.fs.resolvePath(ctx.cwd, withZipDisplay);
  try {
    const st = await ctx.fs.stat(withZipPath);
    if (!st.isDirectory) {
      return {
        displayName: withZipDisplay,
        fullPath: withZipPath,
        exists: true,
      };
    }
  } catch (error) {
    rethrowFatalExecutionError(error);
  }

  if (!hasExtension(rawArchive)) {
    return {
      displayName: withZipDisplay,
      fullPath: withZipPath,
      exists: false,
    };
  }
  return { displayName: rawArchive, fullPath: exactPath, exists: false };
}

async function readBoundedFile(
  ctx: RuntimeCommandContext,
  path: string,
  maxBytes: number,
  site: string,
): Promise<{ data: Uint8Array; lease?: ResourceLease }> {
  const stat = await ctx.fs.stat(path);
  if (stat.size > maxBytes) {
    throw new Error(`Archive entry too large (max ${maxBytes} bytes)`);
  }
  if (stat.size > ctx.limits.maxInputBytes) {
    throw new ExecutionLimitError(
      `zip: input size limit exceeded (${ctx.limits.maxInputBytes} bytes)`,
      "string_length",
    );
  }
  const lease = ctx.executionScope?.reserveBytes("zip input", stat.size, site);
  try {
    const data = await ctx.fs.readFileBuffer(path);
    if (data.byteLength > stat.size) {
      throw new ExecutionLimitError(
        "zip: input grew while being read",
        "string_length",
      );
    }
    ctx.executionScope?.consumeInput(data.byteLength, site);
    return { data, lease };
  } catch (error) {
    lease?.release();
    throw error;
  }
}

function basenameOf(path: string): string {
  const trimmed = path.endsWith("/") ? path.slice(0, -1) : path;
  const idx = trimmed.lastIndexOf("/");
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

interface CollectedFile {
  entry: ZipCreateEntry;
  sourcePath: string;
}

interface PlanSlot {
  item: ZipBuildItem;
  action: "preserved" | "add" | "update";
  existingMtimeMs?: number;
  sourcePath?: string;
}

export const zipCommand: RuntimeCommand = {
  name: "zip",
  async execute(
    args: string[],
    ctx: RuntimeCommandContext,
  ): Promise<ExecResult> {
    if (ctx.signal?.aborted) {
      throw new ExecutionAbortedError("", "zip: operation aborted\n");
    }
    if (hasHelpFlag(args) || args.includes("-h")) {
      return showHelp(zipHelp);
    }

    const parsed = parseZipArgs(args);
    if (!parsed.ok) {
      return parsed.error;
    }

    const { options, positional } = parsed;
    if (positional.length === 0) {
      return invalidArgs("missing archive name");
    }

    const rawArchive = positional[0];
    const inputPaths = positional.slice(1);

    if (options.readFromStdin) {
      const stdinText = decodeBytesToUtf8(await readStdin(ctx));
      for (const line of stdinText.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.length > 0) {
          inputPaths.push(trimmed);
        }
      }
    }

    const target = await resolveArchiveTarget(ctx, rawArchive);
    if (inputPaths.length === 0) {
      return {
        stdout: "",
        stderr: `zip error: Nothing to do! (${target.displayName})\n`,
        exitCode: 12,
      };
    }

    const limits = zipLimits(ctx);
    const leases: ResourceLease[] = [];
    const maxOutput = Math.min(
      ctx.limits.maxOutputSize,
      ctx.limits.maxStringLength,
    );
    const stdoutBuilder = new BoundedStringBuilder(maxOutput, "zip");
    const stderrBuilder = new BoundedStringBuilder(maxOutput, "zip");

    try {
      let existingEntries: ZipParsedEntry[] | null = null;
      if (target.exists) {
        let existingBytes: Uint8Array;
        try {
          const read = await readBoundedFile(
            ctx,
            target.fullPath,
            limits.maxCompressedSize,
            "zip",
          );
          if (read.lease) leases.push(read.lease);
          existingBytes = read.data;
        } catch (error) {
          rethrowFatalExecutionError(error);
          return {
            stdout: "",
            stderr: `zip error: Could not read existing archive (${target.displayName})\n`,
            exitCode: 15,
          };
        }
        const parsedExisting = parseZipArchive(existingBytes, limits);
        if (parsedExisting.error) {
          return {
            stdout: "",
            stderr: `zip error: Zip file structure invalid (${target.displayName})\n`,
            exitCode: 3,
          };
        }
        existingEntries = parsedExisting.entries;
      }

      const collected: CollectedFile[] = [];
      let missingCount = 0;
      const traversalBudget = new FileTraversalBudget({
        limits: ctx.limits,
        signal: ctx.signal,
        executionScope: ctx.executionScope,
        site: "zip",
      });

      const addCollectedFile = async (
        fullPath: string,
        rawMemberPath: string,
        isDirectory: boolean,
        mode: number,
        mtime: Date,
      ): Promise<void> => {
        if (fullPath === target.fullPath) return;

        const normalized = normalizeZipMemberName(rawMemberPath, isDirectory);
        if (normalized.length === 0) return;

        if (
          options.excludes.length > 0 &&
          matchesAnyZipPattern(normalized, options.excludes, isDirectory)
        ) {
          return;
        }

        if (isDirectory && options.junkPaths) {
          return;
        }

        const finalName = options.junkPaths
          ? basenameOf(normalized)
          : normalized;
        if (finalName.length === 0) return;

        if (
          options.junkPaths &&
          options.excludes.length > 0 &&
          matchesAnyZipPattern(finalName, options.excludes, false)
        ) {
          return;
        }

        let content: Uint8Array = new Uint8Array(0);
        if (!isDirectory) {
          const read = await readBoundedFile(
            ctx,
            fullPath,
            limits.maxEntrySize,
            "zip",
          );
          if (read.lease) leases.push(read.lease);
          content = read.data;
        }

        collected.push({
          sourcePath: fullPath,
          entry: {
            name: finalName,
            content,
            isDirectory,
            mode,
            mtime,
            level: options.level,
          },
        });
      };

      for (const rawInput of inputPaths) {
        if (ctx.signal?.aborted) {
          throw new ExecutionAbortedError("", "zip: operation aborted\n");
        }

        const fullInputPath = ctx.fs.resolvePath(ctx.cwd, rawInput);
        let rootStat: FsStat;
        try {
          rootStat = await ctx.fs.stat(fullInputPath);
        } catch (error) {
          rethrowFatalExecutionError(error);
          stderrBuilder.append(
            `zip warning: name not found or no read permission: ${rawInput}\n`,
          );
          missingCount++;
          continue;
        }

        const prefix = normalizeZipMemberName(rawInput, false);

        if (rootStat.isDirectory) {
          if (!options.recursive) {
            await addCollectedFile(
              fullInputPath,
              prefix,
              true,
              rootStat.mode,
              rootStat.mtime,
            );
            continue;
          }

          await traverseFileTree(
            {
              fs: ctx.fs,
              root: fullInputPath,
              symlinks: "never",
              limits: ctx.limits,
              signal: ctx.signal,
              executionScope: ctx.executionScope,
              site: "zip",
              budget: traversalBudget,
            },
            async (node) => {
              if (node.phase !== "enter") return;

              const rel =
                node.path === fullInputPath
                  ? ""
                  : node.path.slice(
                      fullInputPath === "/" ? 1 : fullInputPath.length + 1,
                    );
              const memberPath =
                prefix && rel ? `${prefix}/${rel}` : prefix || rel;

              if (node.isSymlink) {
                try {
                  const targetStat = await ctx.fs.stat(node.path);
                  if (targetStat.isFile) {
                    await addCollectedFile(
                      node.path,
                      memberPath,
                      false,
                      targetStat.mode,
                      targetStat.mtime,
                    );
                  } else if (targetStat.isDirectory && memberPath) {
                    await addCollectedFile(
                      node.path,
                      memberPath,
                      true,
                      targetStat.mode,
                      targetStat.mtime,
                    );
                  }
                } catch (error) {
                  rethrowFatalExecutionError(error);
                  stderrBuilder.append(
                    `zip warning: name not found or no read permission: ${memberPath || rawInput}\n`,
                  );
                  missingCount++;
                }
                return;
              }

              if (node.stat.isDirectory) {
                if (memberPath.length > 0) {
                  await addCollectedFile(
                    node.path,
                    memberPath,
                    true,
                    node.stat.mode,
                    node.stat.mtime,
                  );
                }
                return;
              }

              if (node.stat.isFile) {
                await addCollectedFile(
                  node.path,
                  memberPath,
                  false,
                  node.stat.mode,
                  node.stat.mtime,
                );
              }
            },
          );
        } else if (rootStat.isFile) {
          await addCollectedFile(
            fullInputPath,
            prefix,
            false,
            rootStat.mode,
            rootStat.mtime,
          );
        } else {
          stderrBuilder.append(
            `zip warning: name not found or no read permission: ${rawInput}\n`,
          );
          missingCount++;
        }
      }

      if (collected.length === 0) {
        if (existingEntries === null || missingCount > 0 || !options.update) {
          stderrBuilder.append(
            `zip error: Nothing to do! (${target.displayName})\n`,
          );
          return {
            stdout: "",
            stderr: stderrBuilder.build(),
            exitCode: 12,
          };
        }
        return {
          stdout: "",
          stderr: stderrBuilder.build(),
          exitCode: 0,
        };
      }

      const plan = new Map<string, PlanSlot>();
      const order: string[] = [];

      if (existingEntries !== null) {
        for (const existing of existingEntries) {
          if (!plan.has(existing.name)) {
            order.push(existing.name);
          }
          plan.set(existing.name, {
            action: "preserved",
            existingMtimeMs: existing.mtime.getTime(),
            item: {
              kind: "preserved",
              name: existing.name,
              rawNameBytes: existing.rawNameBytes,
              flags: existing.flags,
              method: existing.method,
              dosTime: existing.dosTime,
              dosDate: existing.dosDate,
              crc32: existing.crc32,
              compressedSize: existing.compressedSize,
              uncompressedSize: existing.uncompressedSize,
              versionMadeBy: existing.versionMadeBy,
              externalAttr: existing.externalAttr,
              compressedData: existing.compressedData,
            },
          });
        }
      }

      let changedCount = 0;
      const seenInRun = new Map<string, string>();

      for (const file of collected) {
        const name = file.entry.name;
        const priorSource = seenInRun.get(name);
        if (priorSource !== undefined) {
          if (options.junkPaths && priorSource !== file.sourcePath) {
            return invalidArgs("cannot repeat names in zip file");
          }
          continue;
        }
        seenInRun.set(name, file.sourcePath);

        const existingSlot = plan.get(name);
        if (existingSlot !== undefined) {
          if (options.update && existingSlot.existingMtimeMs !== undefined) {
            const dos = encodeDosDateTime(file.entry.mtime);
            const newMtimeMs = decodeDosDateTime(
              dos.dosDate,
              dos.dosTime,
            ).mtime.getTime();
            if (newMtimeMs <= existingSlot.existingMtimeMs) {
              continue;
            }
          }
          plan.set(name, {
            action: "update",
            sourcePath: file.sourcePath,
            item: { kind: "new", entry: file.entry },
          });
          changedCount++;
        } else {
          order.push(name);
          plan.set(name, {
            action: "add",
            sourcePath: file.sourcePath,
            item: { kind: "new", entry: file.entry },
          });
          changedCount++;
        }
      }

      if (changedCount === 0 && existingEntries !== null && options.update) {
        return {
          stdout: "",
          stderr: stderrBuilder.build(),
          exitCode: missingCount > 0 ? 18 : 0,
        };
      }

      const buildItems: ZipBuildItem[] = [];
      const actionsByName = new Map<string, "add" | "update">();
      for (const name of order) {
        const slot = plan.get(name);
        if (!slot) continue;
        buildItems.push(slot.item);
        if (slot.action === "add" || slot.action === "update") {
          actionsByName.set(name, slot.action);
        }
      }

      const built = buildZipArchive(buildItems, limits);

      try {
        await ctx.fs.writeFile(target.fullPath, built.data);
      } catch (error) {
        rethrowFatalExecutionError(error);
        return {
          stdout: "",
          stderr: `zip error: Could not create output file (${target.displayName})\n`,
          exitCode: 15,
        };
      }

      if (!options.quiet) {
        for (const w of built.written) {
          const action = actionsByName.get(w.name) ?? "add";
          const prefix = action === "update" ? "updating:" : "  adding:";
          const methodText =
            w.method === ZIP_METHOD_STORE
              ? "(stored 0%)"
              : `(deflated ${w.percentSaved}%)`;
          stdoutBuilder.append(`${prefix} ${w.name} ${methodText}\n`);
        }
      }

      return {
        stdout: stdoutBuilder.build(),
        stderr: stderrBuilder.build(),
        exitCode: missingCount > 0 ? 18 : 0,
      };
    } catch (error) {
      rethrowFatalExecutionError(error);
      const safeMsg = sanitizeErrorMessage(
        error instanceof Error ? error.message : "unknown error",
      );
      return {
        stdout: "",
        stderr: `zip error: ${safeMsg}\n`,
        exitCode: 15,
      };
    } finally {
      for (const lease of leases) {
        lease.release();
      }
    }
  },
};

export const flagsForFuzzing: CommandFuzzInfo = {
  name: "zip",
  flags: [
    { flag: "-q", type: "boolean" },
    { flag: "-r", type: "boolean" },
    { flag: "-j", type: "boolean" },
    { flag: "-u", type: "boolean" },
    { flag: "-0", type: "boolean" },
    { flag: "-1", type: "boolean" },
    { flag: "-6", type: "boolean" },
    { flag: "-9", type: "boolean" },
    { flag: "-x", type: "value", valueHint: "pattern" },
  ],
  needsArgs: true,
};
