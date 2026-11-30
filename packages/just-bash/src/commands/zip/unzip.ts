/**
 * unzip - list, test and extract compressed files in a PKZIP archive
 */

import {
  BoundedByteBuilder,
  BoundedStringBuilder,
} from "../../bounded-builder.js";
import { bytesFromUint8Array, bytesOutput } from "../../encoding.js";
import type { ResourceLease } from "../../execution-scope.js";
import { rethrowFatalExecutionError } from "../../fatal-execution-error.js";
import type { FsStat, IFileSystem } from "../../fs/interface.js";
import { isSameOrDescendantPath, joinPath } from "../../fs/path-utils.js";
import { sanitizeErrorMessage } from "../../fs/sanitize-error.js";
import {
  ExecutionAbortedError,
  ExecutionLimitError,
} from "../../interpreter/errors.js";
import type {
  ExecResult,
  RuntimeCommand,
  RuntimeCommandContext,
} from "../../types.js";
import type { CommandFuzzInfo } from "../fuzz-flags-types.js";
import { hasHelpFlag, showHelp } from "../help.js";
import {
  createArchiveDecodeBudget,
  decompressZipEntry,
  formatDosDateTime,
  parseZipArchive,
  validateDeclaredArchiveLimits,
  ZIP_METHOD_DEFLATE,
  ZipDataError,
  type ZipLimits,
  type ZipParsedEntry,
} from "./zip-format.js";
import {
  isUnsafeSymlinkTarget,
  matchesAnyZipPattern,
  validateSafeExtractPath,
} from "./zip-glob.js";

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

const unzipHelp = {
  name: "unzip",
  summary: "list, test and extract compressed files in a ZIP archive",
  usage: "unzip [OPTION]... ARCHIVE [MEMBER]... [-x EXCLUDE]... [-d DIR]",
  description: [
    "List, test, or extract files from a PKZIP archive.",
    "Appends .zip or .ZIP to ARCHIVE if the exact filename is not found.",
  ],
  options: [
    "-l              list files (short format)",
    "-t              test compressed archive data integrity",
    "-p              extract files to stdout (pipe), no messages",
    "-q              quiet mode (-qq for quieter)",
    "-o              overwrite existing files without prompting",
    "-n              never overwrite existing files",
    "-j              junk paths (do not make directories)",
    "-d DIR          extract files into DIR",
    "-x PATTERN...   exclude files matching PATTERN",
    "-h, --help      display this help and exit",
  ],
  examples: [
    "unzip archive.zip                  Extract archive into current directory",
    "unzip -d out archive.zip           Extract archive into out/",
    "unzip -l archive.zip               List archive contents",
    "unzip -t archive.zip               Test archive integrity",
    "unzip -p archive.zip file.txt      Extract file.txt to stdout",
    "unzip -jo archive.zip -d flat/     Flatten paths and overwrite",
  ],
};

interface UnzipOptions {
  list: boolean;
  test: boolean;
  pipe: boolean;
  quiet: number;
  overwrite: "prompt" | "overwrite" | "never";
  junkPaths: boolean;
  destDir?: string;
  excludes: string[];
}

type ParseUnzipArgsResult =
  | { ok: true; options: UnzipOptions; archive: string; members: string[] }
  | { ok: false; error: ExecResult };

function parseUnzipArgs(args: string[]): ParseUnzipArgsResult {
  const options: UnzipOptions = {
    list: false,
    test: false,
    pipe: false,
    quiet: 0,
    overwrite: "prompt",
    junkPaths: false,
    excludes: [],
  };
  const positional: string[] = [];
  let inExclude = false;
  let endOfOptions = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (endOfOptions) {
      if (inExclude) {
        options.excludes.push(arg);
      } else {
        positional.push(arg);
      }
      continue;
    }

    if (arg === "--") {
      endOfOptions = true;
      continue;
    }

    if (arg === "-d") {
      inExclude = false;
      const dir = args[++i];
      if (dir === undefined) {
        return {
          ok: false,
          error: {
            stdout: "",
            stderr: "unzip: option requires an argument -- 'd'\n",
            exitCode: 10,
          },
        };
      }
      options.destDir = dir;
      continue;
    }

    if (arg.startsWith("-d") && arg.length > 2) {
      inExclude = false;
      options.destDir = arg.slice(2);
      continue;
    }

    if (arg === "-x") {
      inExclude = true;
      continue;
    }

    if (arg.startsWith("--")) {
      return {
        ok: false,
        error: {
          stdout: "",
          stderr: `unzip: unrecognized option '${arg}'\n`,
          exitCode: 10,
        },
      };
    }

    // Options before archive name (or `-d` / `-x` handled above).
    if (arg.startsWith("-") && arg.length > 1 && positional.length === 0) {
      for (let j = 1; j < arg.length; j++) {
        const ch = arg[j];
        if (ch === "l") {
          options.list = true;
        } else if (ch === "t") {
          options.test = true;
        } else if (ch === "p") {
          options.pipe = true;
        } else if (ch === "q") {
          options.quiet++;
        } else if (ch === "o") {
          options.overwrite = "overwrite";
        } else if (ch === "n") {
          options.overwrite = "never";
        } else if (ch === "j") {
          options.junkPaths = true;
        } else if (ch === "d") {
          const rest = arg.slice(j + 1);
          if (rest.length > 0) {
            options.destDir = rest;
          } else {
            const dir = args[++i];
            if (dir === undefined) {
              return {
                ok: false,
                error: {
                  stdout: "",
                  stderr: "unzip: option requires an argument -- 'd'\n",
                  exitCode: 10,
                },
              };
            }
            options.destDir = dir;
          }
          break;
        } else {
          return {
            ok: false,
            error: {
              stdout: "",
              stderr: `unzip: invalid option -- '${ch}'\n`,
              exitCode: 10,
            },
          };
        }
      }
      continue;
    }

    if (inExclude) {
      options.excludes.push(arg);
    } else {
      positional.push(arg);
    }
  }

  if (positional.length === 0) {
    return {
      ok: false,
      error: {
        stdout: "",
        stderr: "unzip: missing archive filename\n",
        exitCode: 10,
      },
    };
  }

  return {
    ok: true,
    options,
    archive: positional[0],
    members: positional.slice(1),
  };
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

async function resolveExistingArchive(
  ctx: RuntimeCommandContext,
  rawArchive: string,
): Promise<{ displayName: string; fullPath: string } | null> {
  const candidates = [rawArchive, `${rawArchive}.zip`, `${rawArchive}.ZIP`];
  for (const candidate of candidates) {
    const fullPath = ctx.fs.resolvePath(ctx.cwd, candidate);
    try {
      const st = await ctx.fs.stat(fullPath);
      if (st.isFile) {
        return { displayName: candidate, fullPath };
      }
    } catch (error) {
      rethrowFatalExecutionError(error);
    }
  }
  return null;
}

async function readArchiveFile(
  ctx: RuntimeCommandContext,
  fullPath: string,
  maxBytes: number,
): Promise<{ data: Uint8Array; lease?: ResourceLease }> {
  const stat = await ctx.fs.stat(fullPath);
  if (stat.size > maxBytes) {
    throw new Error(`Archive too large (max ${maxBytes} bytes)`);
  }
  if (stat.size > ctx.limits.maxInputBytes) {
    throw new ExecutionLimitError(
      `unzip: input size limit exceeded (${ctx.limits.maxInputBytes} bytes)`,
      "string_length",
    );
  }
  const lease = ctx.executionScope?.reserveBytes(
    "unzip input",
    stat.size,
    "unzip",
  );
  try {
    const data = await ctx.fs.readFileBuffer(fullPath);
    if (data.byteLength > stat.size) {
      throw new ExecutionLimitError(
        "unzip: input grew while being read",
        "string_length",
      );
    }
    ctx.executionScope?.consumeInput(data.byteLength, "unzip");
    return { data, lease };
  } catch (error) {
    lease?.release();
    throw error;
  }
}

function selectEntries(
  entries: readonly ZipParsedEntry[],
  members: readonly string[],
  excludes: readonly string[],
): ZipParsedEntry[] {
  const selected: ZipParsedEntry[] = [];
  for (const entry of entries) {
    if (
      members.length > 0 &&
      !matchesAnyZipPattern(entry.name, members, entry.isDirectory)
    ) {
      continue;
    }
    if (
      excludes.length > 0 &&
      matchesAnyZipPattern(entry.name, excludes, entry.isDirectory)
    ) {
      continue;
    }
    selected.push(entry);
  }
  return selected;
}

/**
 * Walk every path component from `destRoot` through `relPath` using `lstat`
 * to prevent extraction through a symlinked directory or overwriting a symlink.
 */
async function checkPathComponentsForSymlinks(
  fs: IFileSystem,
  destRoot: string,
  relPath: string,
  checkFinal: boolean,
): Promise<string | null> {
  const parts = relPath.split("/").filter((p) => p.length > 0);
  let current = destRoot;

  for (let i = 0; i < parts.length; i++) {
    const isFinal = i === parts.length - 1;
    current = joinPath(current, parts[i]);
    try {
      const st = await fs.lstat(current);
      if (st.isSymbolicLink) {
        return isFinal
          ? "refuses to overwrite symlink"
          : "refuses to extract through symlink";
      }
      if (!isFinal && !st.isDirectory) {
        return "parent path is not a directory";
      }
    } catch (error) {
      rethrowFatalExecutionError(error);
      // Component does not exist yet; nothing deeper can exist as a symlink.
      if (!isFinal || checkFinal) {
        return null;
      }
    }
  }
  return null;
}

async function ensureSafeParentDirs(
  fs: IFileSystem,
  destRoot: string,
  relPath: string,
): Promise<string | null> {
  const parts = relPath.split("/").filter((p) => p.length > 0);
  let current = destRoot;

  for (let i = 0; i < parts.length - 1; i++) {
    current = joinPath(current, parts[i]);
    try {
      const st = await fs.lstat(current);
      if (st.isSymbolicLink) {
        return "refuses to extract through symlink";
      }
      if (!st.isDirectory) {
        return "parent path is not a directory";
      }
    } catch (error) {
      rethrowFatalExecutionError(error);
      await fs.mkdir(current);
    }
  }
  return null;
}

function formatDisplayTarget(
  destDir: string | undefined,
  safePath: string,
): string {
  if (!destDir) return safePath;
  const trimmed = destDir.replace(/\/+$/, "");
  if (trimmed === "" || trimmed === "/") {
    return `/${safePath}`;
  }
  return `${trimmed}/${safePath}`;
}

export const unzipCommand: RuntimeCommand = {
  name: "unzip",
  async execute(
    args: string[],
    ctx: RuntimeCommandContext,
  ): Promise<ExecResult> {
    if (ctx.signal?.aborted) {
      throw new ExecutionAbortedError("", "unzip: operation aborted\n");
    }
    if (hasHelpFlag(args) || args.includes("-h")) {
      return showHelp(unzipHelp);
    }

    const parsed = parseUnzipArgs(args);
    if (!parsed.ok) {
      return parsed.error;
    }

    const { options, archive, members } = parsed;
    const resolved = await resolveExistingArchive(ctx, archive);
    if (!resolved) {
      return {
        stdout: "",
        stderr: `unzip:  cannot find or open ${archive}, ${archive}.zip or ${archive}.ZIP.\n`,
        exitCode: 9,
      };
    }

    const limits = zipLimits(ctx);
    const maxOutput = Math.min(
      ctx.limits.maxOutputSize,
      ctx.limits.maxStringLength,
    );
    const stdoutBuilder = new BoundedStringBuilder(maxOutput, "unzip");
    const stderrBuilder = new BoundedStringBuilder(maxOutput, "unzip");

    let archiveLease: ResourceLease | undefined;
    try {
      let archiveData: Uint8Array;
      try {
        const read = await readArchiveFile(
          ctx,
          resolved.fullPath,
          limits.maxCompressedSize,
        );
        archiveData = read.data;
        archiveLease = read.lease;
      } catch (error) {
        rethrowFatalExecutionError(error);
        const msg = sanitizeErrorMessage(
          error instanceof Error ? error.message : "cannot read archive",
        );
        return {
          stdout: "",
          stderr: `unzip:  ${resolved.displayName}: ${msg}\n`,
          exitCode: 2,
        };
      }

      const parsedArchive = parseZipArchive(archiveData, limits);
      if (parsedArchive.error) {
        return {
          stdout: "",
          stderr: `unzip:  ${resolved.displayName}: ${parsedArchive.error}\n`,
          exitCode: 2,
        };
      }

      const selected = selectEntries(
        parsedArchive.entries,
        members,
        options.excludes,
      );
      const noMatches = members.length > 0 && selected.length === 0;

      // Mode: -l (list)
      if (options.list) {
        if (options.quiet === 0) {
          stdoutBuilder.append(`Archive:  ${resolved.displayName}\n`);
        }
        stdoutBuilder.append("  Length      Date    Time    Name\n");
        stdoutBuilder.append("---------  ---------- -----   ----\n");
        let totalSize = 0;
        for (const entry of selected) {
          if (ctx.signal?.aborted) {
            throw new ExecutionAbortedError("", "unzip: operation aborted\n");
          }
          const lenStr = String(entry.uncompressedSize).padStart(9, " ");
          const dtStr = formatDosDateTime(entry.dosDate, entry.dosTime);
          stdoutBuilder.append(`${lenStr}  ${dtStr}   ${entry.name}\n`);
          totalSize += entry.uncompressedSize;
        }
        stdoutBuilder.append("---------                     -------\n");
        const totalStr = String(totalSize).padStart(9, " ");
        const fileWord = selected.length === 1 ? "file" : "files";
        stdoutBuilder.append(
          `${totalStr}                     ${selected.length} ${fileWord}\n`,
        );
        return {
          stdout: stdoutBuilder.build(),
          stderr: "",
          exitCode: noMatches ? 11 : 0,
        };
      }

      if (noMatches) {
        return {
          stdout: "",
          stderr: `caution: filename not matched:  ${members.join(", ")}\n`,
          exitCode: 11,
        };
      }

      const declaredLimitError = validateDeclaredArchiveLimits(
        selected,
        limits,
      );
      if (declaredLimitError) {
        return {
          stdout: "",
          stderr: `unzip:  ${resolved.displayName}: ${declaredLimitError}\n`,
          exitCode: 2,
        };
      }

      const decodeBudget = createArchiveDecodeBudget(
        archiveData.length,
        limits,
      );

      // Mode: -t (test integrity)
      if (options.test) {
        if (options.quiet === 0) {
          stdoutBuilder.append(`Archive:  ${resolved.displayName}\n`);
        }
        let errorCount = 0;
        for (const entry of selected) {
          if (ctx.signal?.aborted) {
            throw new ExecutionAbortedError("", "unzip: operation aborted\n");
          }
          let entryLease: ResourceLease | undefined;
          try {
            const decoded = decompressZipEntry(entry, decodeBudget, limits);
            entryLease = decoded.lease;
            if (options.quiet === 0) {
              const paddedName =
                entry.name.length < 24
                  ? entry.name.padEnd(24, " ")
                  : `${entry.name} `;
              stdoutBuilder.append(`    testing: ${paddedName} OK\n`);
            }
          } catch (error) {
            rethrowFatalExecutionError(error);
            if (error instanceof ZipDataError) {
              if (error.code === "limit") {
                return {
                  stdout: stdoutBuilder.build(),
                  stderr: `unzip: ${entry.name}: ${sanitizeErrorMessage(error.message)}\n`,
                  exitCode: 2,
                };
              }
              errorCount++;
              stdoutBuilder.append(
                `    testing: ${entry.name}  ${error.message}\n`,
              );
            } else {
              errorCount++;
              const safeMsg = sanitizeErrorMessage(
                error instanceof Error ? error.message : "unknown error",
              );
              stdoutBuilder.append(`    testing: ${entry.name}  ${safeMsg}\n`);
            }
          } finally {
            entryLease?.release();
          }
        }

        if (errorCount === 0) {
          if (options.quiet < 2) {
            stdoutBuilder.append(
              `No errors detected in compressed data of ${resolved.displayName}.\n`,
            );
          }
          return { stdout: stdoutBuilder.build(), stderr: "", exitCode: 0 };
        }
        stdoutBuilder.append(
          `At least one error was detected in ${resolved.displayName}.\n`,
        );
        return { stdout: stdoutBuilder.build(), stderr: "", exitCode: 2 };
      }

      // Mode: -p (extract to stdout as raw bytes)
      if (options.pipe) {
        const outBytes = new BoundedByteBuilder(maxOutput, "unzip");
        for (const entry of selected) {
          if (ctx.signal?.aborted) {
            throw new ExecutionAbortedError("", "unzip: operation aborted\n");
          }
          if (entry.isDirectory || entry.isSymlink) continue;
          let entryLease: ResourceLease | undefined;
          try {
            const decoded = decompressZipEntry(entry, decodeBudget, limits);
            entryLease = decoded.lease;
            outBytes.append(decoded.data);
          } catch (error) {
            rethrowFatalExecutionError(error);
            const msg =
              error instanceof ZipDataError
                ? error.message
                : sanitizeErrorMessage(
                    error instanceof Error ? error.message : "extract failed",
                  );
            return {
              stdout: "",
              stderr: `unzip: ${entry.name}: ${msg}\n`,
              exitCode: 2,
            };
          } finally {
            entryLease?.release();
          }
        }
        return {
          ...bytesOutput(bytesFromUint8Array(outBytes.build())),
          stderr: "",
          exitCode: 0,
        };
      }

      // Mode: default extraction
      const destRoot = options.destDir
        ? ctx.fs.resolvePath(ctx.cwd, options.destDir)
        : ctx.cwd;

      if (options.destDir) {
        try {
          const st = await ctx.fs.lstat(destRoot);
          if (!st.isDirectory) {
            return {
              stdout: "",
              stderr: `unzip: cannot create extraction directory: ${options.destDir}\n`,
              exitCode: 2,
            };
          }
        } catch (error) {
          rethrowFatalExecutionError(error);
          try {
            await ctx.fs.mkdir(destRoot, { recursive: true });
          } catch (mkdirError) {
            rethrowFatalExecutionError(mkdirError);
            return {
              stdout: "",
              stderr: `unzip: cannot create extraction directory: ${options.destDir}\n`,
              exitCode: 2,
            };
          }
        }
      }

      if (options.quiet === 0) {
        stdoutBuilder.append(`Archive:  ${resolved.displayName}\n`);
      }

      let hasErrors = false;
      let hasWarnings = false;

      for (const entry of selected) {
        if (ctx.signal?.aborted) {
          throw new ExecutionAbortedError("", "unzip: operation aborted\n");
        }

        const pathCheck = validateSafeExtractPath(
          entry.name,
          options.junkPaths,
        );
        if (pathCheck.error || !pathCheck.safePath) {
          stderrBuilder.append(
            `unzip: ${entry.name}: ${pathCheck.error ?? "Invalid path"}\n`,
          );
          hasErrors = true;
          continue;
        }

        const safePath = pathCheck.safePath;
        const targetPath = ctx.fs.resolvePath(destRoot, safePath);
        if (!isSameOrDescendantPath(destRoot, targetPath)) {
          stderrBuilder.append(
            `unzip: ${entry.name}: Path escapes extraction directory\n`,
          );
          hasErrors = true;
          continue;
        }

        const displayTarget = formatDisplayTarget(options.destDir, safePath);

        if (entry.isSymlink) {
          let linkTarget: string;
          let entryLease: ResourceLease | undefined;
          try {
            const decoded = decompressZipEntry(entry, decodeBudget, limits);
            entryLease = decoded.lease;
            linkTarget = utf8Decoder.decode(decoded.data);
          } catch (error) {
            rethrowFatalExecutionError(error);
            if (error instanceof ZipDataError && error.code === "limit") {
              return {
                stdout: stdoutBuilder.build(),
                stderr: `unzip: ${entry.name}: ${sanitizeErrorMessage(error.message)}\n`,
                exitCode: 2,
              };
            }
            const msg =
              error instanceof ZipDataError
                ? error.message
                : sanitizeErrorMessage(
                    error instanceof Error ? error.message : "extract failed",
                  );
            stderrBuilder.append(`unzip: ${entry.name}: ${msg}\n`);
            hasErrors = true;
            continue;
          } finally {
            entryLease?.release();
          }

          if (isUnsafeSymlinkTarget(linkTarget)) {
            stderrBuilder.append(
              `unzip: ${entry.name}: unsafe symlink target\n`,
            );
            hasErrors = true;
            continue;
          }

          const symCheck = await checkPathComponentsForSymlinks(
            ctx.fs,
            destRoot,
            safePath,
            true,
          );
          if (symCheck) {
            stderrBuilder.append(`unzip: ${entry.name}: ${symCheck}\n`);
            hasErrors = true;
            continue;
          }

          let exists = false;
          try {
            await ctx.fs.lstat(targetPath);
            exists = true;
          } catch (error) {
            rethrowFatalExecutionError(error);
          }

          if (exists) {
            if (options.overwrite === "never") continue;
            if (options.overwrite === "prompt") {
              stderrBuilder.append(
                `unzip: ${displayTarget}: already exists; use -o to overwrite or -n to skip\n`,
              );
              hasWarnings = true;
              continue;
            }
            await ctx.fs.rm(targetPath);
          }

          const parentErr = await ensureSafeParentDirs(
            ctx.fs,
            destRoot,
            safePath,
          );
          if (parentErr) {
            stderrBuilder.append(`unzip: ${entry.name}: ${parentErr}\n`);
            hasErrors = true;
            continue;
          }

          try {
            await ctx.fs.symlink(linkTarget, targetPath);
            if (options.quiet === 0) {
              stdoutBuilder.append(
                `    linking: ${displayTarget}  -> ${linkTarget}\n`,
              );
            }
          } catch (error) {
            rethrowFatalExecutionError(error);
            stderrBuilder.append(
              `unzip: ${entry.name}: cannot create symlink\n`,
            );
            hasErrors = true;
          }
          continue;
        }

        if (entry.isDirectory) {
          if (options.junkPaths) continue;

          const symCheck = await checkPathComponentsForSymlinks(
            ctx.fs,
            destRoot,
            safePath,
            true,
          );
          if (symCheck) {
            stderrBuilder.append(`unzip: ${entry.name}: ${symCheck}\n`);
            hasErrors = true;
            continue;
          }

          let existingStat: FsStat | undefined;
          try {
            existingStat = await ctx.fs.lstat(targetPath);
          } catch (error) {
            rethrowFatalExecutionError(error);
          }

          if (existingStat) {
            if (!existingStat.isDirectory) {
              stderrBuilder.append(
                `unzip: ${displayTarget}: exists and is not a directory\n`,
              );
              hasErrors = true;
            }
            continue;
          }

          const parentErr = await ensureSafeParentDirs(
            ctx.fs,
            destRoot,
            safePath,
          );
          if (parentErr) {
            stderrBuilder.append(`unzip: ${entry.name}: ${parentErr}\n`);
            hasErrors = true;
            continue;
          }

          await ctx.fs.mkdir(targetPath);
          if (entry.unixMode !== undefined) {
            try {
              await ctx.fs.chmod(targetPath, entry.unixMode & 0o777);
            } catch (error) {
              rethrowFatalExecutionError(error);
            }
          }
          if (options.quiet === 0) {
            stdoutBuilder.append(`   creating: ${displayTarget}/\n`);
          }
          continue;
        }

        // Regular file extraction
        const symCheck = await checkPathComponentsForSymlinks(
          ctx.fs,
          destRoot,
          safePath,
          true,
        );
        if (symCheck) {
          stderrBuilder.append(`unzip: ${entry.name}: ${symCheck}\n`);
          hasErrors = true;
          continue;
        }

        let existingStat: FsStat | undefined;
        try {
          existingStat = await ctx.fs.lstat(targetPath);
        } catch (error) {
          rethrowFatalExecutionError(error);
        }

        if (existingStat) {
          if (existingStat.isDirectory) {
            stderrBuilder.append(
              `unzip: ${displayTarget}: cannot overwrite directory with file\n`,
            );
            hasErrors = true;
            continue;
          }
          if (options.overwrite === "never") {
            continue;
          }
          if (options.overwrite === "prompt") {
            stderrBuilder.append(
              `unzip: ${displayTarget}: already exists; use -o to overwrite or -n to skip\n`,
            );
            hasWarnings = true;
            continue;
          }
        }

        // Decompress and verify CRC before touching destination directories/files.
        let entryLease: ResourceLease | undefined;
        try {
          const decoded = decompressZipEntry(entry, decodeBudget, limits);
          entryLease = decoded.lease;

          const parentErr = await ensureSafeParentDirs(
            ctx.fs,
            destRoot,
            safePath,
          );
          if (parentErr) {
            stderrBuilder.append(`unzip: ${entry.name}: ${parentErr}\n`);
            hasErrors = true;
            continue;
          }

          await ctx.fs.writeFile(targetPath, decoded.data);

          if (entry.unixMode !== undefined) {
            try {
              await ctx.fs.chmod(targetPath, entry.unixMode & 0o777);
            } catch (error) {
              rethrowFatalExecutionError(error);
            }
          }
          try {
            await ctx.fs.utimes(targetPath, entry.mtime, entry.mtime);
          } catch (error) {
            rethrowFatalExecutionError(error);
          }

          if (options.quiet === 0) {
            const verb =
              entry.method === ZIP_METHOD_DEFLATE
                ? "  inflating:"
                : " extracting:";
            stdoutBuilder.append(`${verb} ${displayTarget}\n`);
          }
        } catch (error) {
          rethrowFatalExecutionError(error);
          if (error instanceof ZipDataError) {
            if (error.code === "limit") {
              return {
                stdout: stdoutBuilder.build(),
                stderr: `unzip: ${entry.name}: ${sanitizeErrorMessage(error.message)}\n`,
                exitCode: 2,
              };
            }
            stderrBuilder.append(`unzip: ${entry.name}: ${error.message}\n`);
            hasErrors = true;
          } else {
            const safeMsg = sanitizeErrorMessage(
              error instanceof Error ? error.message : "extract failed",
            );
            stderrBuilder.append(`unzip: ${entry.name}: ${safeMsg}\n`);
            hasErrors = true;
          }
        } finally {
          entryLease?.release();
        }
      }

      return {
        stdout: stdoutBuilder.build(),
        stderr: stderrBuilder.build(),
        exitCode: hasErrors ? 2 : hasWarnings ? 1 : 0,
      };
    } finally {
      archiveLease?.release();
    }
  },
};

export const flagsForFuzzing: CommandFuzzInfo = {
  name: "unzip",
  flags: [
    { flag: "-l", type: "boolean" },
    { flag: "-t", type: "boolean" },
    { flag: "-p", type: "boolean" },
    { flag: "-q", type: "boolean" },
    { flag: "-o", type: "boolean" },
    { flag: "-n", type: "boolean" },
    { flag: "-j", type: "boolean" },
    { flag: "-d", type: "value", valueHint: "path" },
    { flag: "-x", type: "value", valueHint: "pattern" },
  ],
  needsArgs: true,
};
