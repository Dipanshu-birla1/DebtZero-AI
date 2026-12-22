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

const IGNORED = new Set([
  ".git", "node_modules", "dist", "build",
  ".omega", ".debtzero", "coverage",
  ".next", ".venv", "venv"
]);

const EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs",
  ".cjs", ".py", ".java", ".go", ".rs",
  ".cs", ".php", ".rb", ".kt", ".swift"
]);

async function collectFiles(
  directory: string,
  root: string,
  output: string[]
): Promise<void> {
  if (output.length >= 500) return;

  const entries = await readdir(directory, { withFileTypes: true });

  for (const entry of entries) {
    if (output.length >= 500) break;

    const fullPath = path.join(directory, entry.name);

    if (entry.isDirectory()) {
      if (!IGNORED.has(entry.name)) {
        await collectFiles(fullPath, root, output);
      }
    } else if (
      entry.isFile() &&
      EXTENSIONS.has(path.extname(entry.name).toLowerCase())
    ) {
      output.push(path.relative(root, fullPath));
    }
  }
}

export async function scanWorkspace(runId: string): Promise<ScanResult> {
  const root = process.cwd();
  const files: string[] = [];

  await collectFiles(root, root, files);

  const candidates: DebtCandidate[] = [];

  for (const relativePath of files) {
    let content: string;

    try {
      content = await readFile(path.join(root, relativePath), "utf8");
    } catch {
      continue;
    }

    content.split(/\r?\n/).forEach((line, index) => {
      const match = line.match(/^\s*(?:\/\/|#|\/\*|\*|<!--)\s*(TODO|FIXME|HACK|XXX)\b/i);

      if (match) {
        candidates.push({
          file: relativePath,
          line: index + 1,
          marker: match[1].toUpperCase(),
          text: line.trim().slice(0, 240)
        });
      }
    });
  }

  const directory = path.join(root, ".debtzero", "runs");
  const checkpoint = path.join(directory, `${runId}.json`);

  const result: ScanResult = {
    runId,
    status: "completed",
    scannedAt: new Date().toISOString(),
    filesScanned: files.length,
    candidateCount: candidates.length,
    candidates,
    checkpointPath: path.relative(root, checkpoint)
  };

  await mkdir(directory, { recursive: true });

  const temporary = `${checkpoint}.tmp`;

  await writeFile(temporary, JSON.stringify(result, null, 2), "utf8");
  await rename(temporary, checkpoint);

  return result;
}


