import { createHash } from 'node:crypto';
import { contentTokens } from '@collab/shared';
import { aiError } from './errors.ts';

/**
 * Embedding providers. The model id is stored on every chunk; retrieval compares only vectors of
 * the same model, and a model change re-indexes every sheet (it is part of the fingerprint).
 */
export interface EmbeddingProvider {
  /** Stored on chunks, e.g. "fake-hash-256" or "http:voyage-3.5-lite:1024". */
  readonly model: string;
  readonly dim: number;
  readonly kind: 'fake' | 'real';
  embed(texts: string[], signal?: AbortSignal): Promise<number[][]>;
}

function normalize(v: number[]): number[] {
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return n === 0 ? v : v.map((x) => x / n);
}

/**
 * Deterministic "hashing trick" embedding for tests and local development: each content word (and
 * each pair of neighbouring words) adds ±1 to a bucket chosen by its SHA-256. Captures word overlap,
 * NOT meaning ("car" and "automobile" are unrelated). Unit length, so dot product = cosine.
 */
export class FakeEmbeddingProvider implements EmbeddingProvider {
  readonly kind = 'fake' as const;
  readonly model: string;
  constructor(readonly dim = 256) {
    this.model = `fake-hash-${dim}`;
  }
  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((t) => this.one(t));
  }
  one(text: string): number[] {
    const v = new Array<number>(this.dim).fill(0);
    const toks = contentTokens(text);
    const feats = [...toks, ...toks.slice(1).map((t, i) => `${toks[i]}_${t}`)];
    for (const f of feats) {
      const h = createHash('sha256').update(f).digest();
      const bucket = h.readUInt32BE(0) % this.dim;
      v[bucket]! += h[4]! & 1 ? 1 : -1;
    }
    return normalize(v);
  }
}

/**
 * Optional real provider: any HTTP endpoint with the common `POST {input: string[], model}` →
 * `{data: [{embedding: number[]}]}` shape (Voyage AI, the embeddings partner Anthropic documents,
 * uses it). Configured only through environment variables; NOT exercised against a live service
 * in this repository (tests use a local stub server).
 */
export class HttpEmbeddingProvider implements EmbeddingProvider {
  readonly kind = 'real' as const;
  readonly model: string;
  constructor(
    private url: string,
    private apiKey: string,
    private modelName: string,
    readonly dim: number,
    private timeoutMs: number,
  ) {
    this.model = `http:${modelName}:${dim}`;
  }
  async embed(texts: string[], signal?: AbortSignal): Promise<number[][]> {
    if (!texts.length) return [];
    const timeout = AbortSignal.timeout(this.timeoutMs);
    let res: Response;
    try {
      res = await fetch(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify({ input: texts, model: this.modelName }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (e) {
      throw (e as Error).name === 'TimeoutError' ? aiError.timeout() : aiError.provider('embedding request failed');
    }
    if (res.status === 429) throw aiError.busy();
    if (!res.ok) throw aiError.provider(`embedding endpoint returned ${res.status}`);
    const body = (await res.json().catch(() => null)) as { data?: Array<{ embedding?: unknown }> } | null;
    const vectors = body?.data?.map((d) => d.embedding);
    if (
      !vectors ||
      vectors.length !== texts.length ||
      vectors.some((v) => !Array.isArray(v) || v.length !== this.dim || v.some((x) => typeof x !== 'number' || !Number.isFinite(x)))
    ) {
      throw aiError.badOutput('embedding response has the wrong shape or dimension');
    }
    return (vectors as number[][]).map(normalize);
  }
}
