import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { chmodSync, createWriteStream, existsSync, rmSync, statSync } from "node:fs";
import { arch, platform } from "node:os";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { ensureDir, paths } from "../utils/paths.js";
import { CctxError } from "../utils/errors.js";

/** Pinned release. Checksums are the ones GitHub publishes for these assets. */
const VERSION = "v0.40.26";
const ASSETS: Record<string, { file: string; sha256: string }> = {
  "darwin-arm64": { file: "ollama-darwin.tgz", sha256: "9398294c675959cbe0e01aa87682dc01efd36a38d307eaa7ce1ba4bae040ab3c" },
  "darwin-x64": { file: "ollama-darwin.tgz", sha256: "9398294c675959cbe0e01aa87682dc01efd36a38d307eaa7ce1ba4bae040ab3c" },
  "linux-x64": { file: "ollama-linux-amd64.tar.zst", sha256: "af4d3fd9162092b20626fcf1c28903d45fffe4b32a58a10343121467122a802d" },
  "linux-arm64": { file: "ollama-linux-arm64.tar.zst", sha256: "9be76f2e6c315b9d60b4a4bdcf6620e91bb742ab238f0daffb71a4c8e110aaaa" },
  "win32-x64": { file: "ollama-windows-amd64.zip", sha256: "29af00634c3e9122d0c48bc4973b96b5a1fd62ce359b0a25043c36c522bfc891" },
  "win32-arm64": { file: "ollama-windows-arm64.zip", sha256: "fe1fd4d173883f2f4cc2dee2b33df05412afdc7ca4635690a3048aaa67687984" },
};

/** The managed binary, wherever this platform's archive put it. */
export function installedOllama(): string | null {
  for (const p of [paths.ollamaBinary, join(paths.bin, "bin", "ollama")]) {
    if (existsSync(p) && statSync(p).size > 1024 * 1024) return p;
  }
  return null;
}

export function isOllamaInstalled(): boolean {
  return installedOllama() !== null;
}

/** Download the pinned Ollama build, verify it, and only then unpack it. */
export async function downloadOllama(onProgress?: (done: number, total: number) => void): Promise<void> {
  const asset = ASSETS[`${platform()}-${arch()}`];
  if (!asset) throw new CctxError("UNSUPPORTED_PLATFORM", `No Ollama build for ${platform()}-${arch()}. Install it from https://ollama.com.`);
  ensureDir(paths.bin);
  const archive = join(paths.bin, asset.file);
  try {
    const res = await fetch(`https://github.com/ollama/ollama/releases/download/${VERSION}/${asset.file}`);
    if (!res.ok || !res.body) throw new CctxError("DOWNLOAD_FAILED", `Ollama download failed: HTTP ${res.status}`);
    const total = Number(res.headers.get("content-length") ?? 0);
    const hash = createHash("sha256");
    let done = 0;
    const meter = new Transform({
      transform(chunk: Buffer, _enc, next) {
        hash.update(chunk);
        done += chunk.length;
        onProgress?.(done, total);
        next(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream), meter, createWriteStream(archive));
    if (hash.digest("hex") !== asset.sha256) {
      throw new CctxError("DOWNLOAD_CORRUPT", "The Ollama download does not match its published checksum. Nothing was installed.");
    }
    // Windows 10+ ships bsdtar, which also reads zip files.
    await promisify(execFile)("tar", ["-xf", archive, "-C", paths.bin]);
    const nested = join(paths.bin, "bin", "ollama");
    if (!existsSync(paths.ollamaBinary) && !existsSync(nested)) throw new CctxError("DOWNLOAD_FAILED", "The Ollama archive had an unexpected layout.");
    chmodSync(existsSync(paths.ollamaBinary) ? paths.ollamaBinary : nested, 0o755);
  } finally {
    rmSync(archive, { force: true });
  }
}
