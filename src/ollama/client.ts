import { CctxError } from "../utils/errors.js";

export interface GenerateOptions {
  model: string;
  prompt: string;
  system?: string;
  temperature?: number;
  format?: "json";
  numCtx?: number;
  numGpu?: number;   // -1 = all available GPU layers, 0 = CPU only; Ollama auto-detects if omitted
  timeoutMs?: number;
  /** How long Ollama keeps the model loaded after this call (e.g. "30m").
   *  Hot-path callers set this so the next hook invocation skips model load. */
  keepAlive?: string;
}

export interface GenerateResult {
  response: string;
  totalDurationMs: number;
  evalCount: number;
}

export class OllamaClient {
  constructor(private readonly baseUrl: string) {}

  async ping(timeoutMs = 1500): Promise<boolean> {
    try {
      return (await fetch(`${this.baseUrl}/api/tags`, { signal: AbortSignal.timeout(timeoutMs) })).ok;
    } catch {
      return false;
    }
  }

  async listModels(): Promise<string[]> {
    const res = await fetch(`${this.baseUrl}/api/tags`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new CctxError("OLLAMA_UNREACHABLE", `Ollama returned ${res.status} from /api/tags`);
    const body = (await res.json()) as { models?: Array<{ name: string }> };
    return (body.models ?? []).map((m) => m.name);
  }

  async hasModel(model: string): Promise<boolean> {
    return (await this.listModels()).some((m) => m === model || m.startsWith(`${model}:`));
  }

  async pull(model: string, onProgress?: (status: string, completed: number, total: number) => void): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/pull`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: model, stream: true }),
    });
    if (!res.ok || !res.body) {
      throw new CctxError("OLLAMA_PULL_FAILED", `pull ${model}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    }
    const decoder = new TextDecoder();
    let rest = "";
    for await (const chunk of res.body) {
      // A JSON line can be split across network chunks.
      const lines = (rest + decoder.decode(chunk as Uint8Array, { stream: true })).split("\n");
      rest = lines.pop()!;
      for (const line of lines) {
        if (!line.trim()) continue;
        const ev = JSON.parse(line) as { status?: string; completed?: number; total?: number; error?: string };
        if (ev.error) throw new CctxError("OLLAMA_PULL_FAILED", ev.error);
        onProgress?.(ev.status ?? "", ev.completed ?? 0, ev.total ?? 0);
      }
    }
  }

  async generate(opts: GenerateOptions): Promise<GenerateResult> {
    try {
      const res = await fetch(`${this.baseUrl}/api/generate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: opts.model,
          prompt: opts.prompt,
          system: opts.system,
          stream: false,
          format: opts.format,
          ...(opts.keepAlive !== undefined && { keep_alive: opts.keepAlive }),
          options: {
            temperature: opts.temperature ?? 0.2,
            num_ctx: opts.numCtx ?? 4096,
            ...(opts.numGpu !== undefined && { num_gpu: opts.numGpu }),
          },
        }),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
      });
      if (res.status !== 200) {
        const text = await res.text();
        throw new CctxError("OLLAMA_GENERATE_FAILED", `generate ${opts.model}: HTTP ${res.status} ${text.slice(0, 200)}`);
      }
      const body = (await res.json()) as {
        response: string;
        total_duration?: number;
        eval_count?: number;
      };
      return {
        response: body.response,
        totalDurationMs: Math.round((body.total_duration ?? 0) / 1e6),
        evalCount: body.eval_count ?? 0,
      };
    } catch (e) {
      if (e instanceof CctxError) throw e;
      if ((e as Error).name === "TimeoutError") {
        throw new CctxError("OLLAMA_TIMEOUT", `Ollama generate timed out after ${opts.timeoutMs ?? 60_000}ms`);
      }
      throw new CctxError("OLLAMA_UNREACHABLE", `Ollama generate failed: ${(e as Error).message}`, { cause: e });
    }
  }
}

export function clientFromConfig(port: number): OllamaClient {
  return new OllamaClient(`http://127.0.0.1:${port}`);
}
