import {
  readdir,
  readFile,
  mkdir,
  writeFile,
  rename
} from "node:fs/promises";
import path from "node:path";

export interface DebtCandidate {
  file: string;
  line: number;
  marker: string;
  text: string;
}

export interface ScanResult {
  runId: string;
  status: "completed";
  scannedAt: string;
  filesScanned: number;
  candidateCount: number;
  candidates: DebtCandidate[];
  checkpointPath: string;
}

const IGNORED_DIRECTORIES = new Set([
  ".git",
  ".omega",
  ".debtzero",
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".next",
  ".venv",
  "venv"
]);

const SOURCE_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs",
  ".cjs", ".py", ".java", ".go", ".rs",
  ".cs", ".php", ".rb", ".kt", ".swift"
]);

const COMMENT_PREFIXES = ["//", "#", "/*", "*", "<!--"];
const MARKERS = ["TODO", "FIXME", "HACK", "XXX"];
const MAX_FILES = 500;
const MAX_FILE_SIZE = 1_000_000;

function validateRunId(runId: string): void {
  const allowed = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-";

  if (!runId || runId.length > 80) {
    throw new Error("Invalid run ID.");
  }

  for (const character of runId) {
    if (!allowed.includes(character)) {
      throw new Error("Invalid run ID.");
    }
  }
}

function markerInComment(line: string): string | undefined {
  const content = line.trimStart();

  const prefix = COMMENT_PREFIXES.find(value =>
    content.startsWith(value)
  );

  if (!prefix) return undefined;

  const body = content.slice(prefix.length).trimStart();

  for (const marker of MARKERS) {
    if (!body.startsWith(marker)) continue;

    const nextCharacter = body.charAt(marker.length);

    if (
      nextCharacter === "" ||
      nextCharacter === " " ||
      nextCharacter === "\t" ||
      nextCharacter === ":" ||
      nextCharacter === "-"
    ) {
      return marker;
    }
  }

  return undefined;
}

async function collectFiles(
  directory: string,
  root: string,
  output: string[]
): Promise<void> {
  if (output.length >= MAX_FILES) return;

  const entries = await readdir(directory, { withFileTypes: true });

  for (const entry of entries) {
    if (output.length >= MAX_FILES) break;

    const fullPath = path.join(directory, entry.name);

    if (entry.isDirectory()) {
      if (!IGNORED_DIRECTORIES.has(entry.name)) {
        await collectFiles(fullPath, root, output);
      }

      continue;
    }

    if (!entry.isFile()) continue;

    if (
      SOURCE_EXTENSIONS.has(
        path.extname(entry.name).toLowerCase()
      )
    ) {
      output.push(path.relative(root, fullPath));
    }
  }
}

export async function scanWorkspace(
  runId: string,
  rootDirectory: string = process.cwd()
): Promise<ScanResult> {
  validateRunId(runId);

  const root = path.resolve(rootDirectory);
  const files: string[] = [];

  await collectFiles(root, root, files);

  const candidates: DebtCandidate[] = [];

  for (const relativePath of files) {
    const absolutePath = path.join(root, relativePath);
    const content = await readFile(absolutePath);

    if (content.byteLength > MAX_FILE_SIZE) continue;

    const lines = content.toString("utf8").split("\n");

    lines.forEach((line, index) => {
      const marker = markerInComment(line);

      if (marker) {
        candidates.push({
          file: relativePath,
          line: index + 1,
          marker,
          text: line.trim().slice(0, 240)
        });
      }
    });
  }

  const checkpointDirectory = path.join(
    root,
    ".debtzero",
    "runs"
  );

  const checkpoint = path.join(
    checkpointDirectory,
    `${runId}.json`
  );

  const result: ScanResult = {
    runId,
    status: "completed",
    scannedAt: new Date().toISOString(),
    filesScanned: files.length,
    candidateCount: candidates.length,
    candidates,
    checkpointPath: path.relative(root, checkpoint)
  };

  await mkdir(checkpointDirectory, { recursive: true });

  const temporary = `${checkpoint}.tmp`;

  await writeFile(
    temporary,
    JSON.stringify(result, null, 2),
    "utf8"
  );

  await rename(temporary, checkpoint);

  return result;
}
