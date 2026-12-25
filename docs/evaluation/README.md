# Evaluation

Two separate measurements. Never quote a number without naming the question set and the provider.

## 1. Retrieval: old against new embeddings

`RetrievalEvalTest` creates the workspace in `backend-java/src/test/resources/retrieval/corpus-v1.json`
(12 sheets, 60 items) through the public API, indexes it with each embedding model and asks every question
through the same `Retrieval.hybridSearch` that the product uses.

- **recall@5**: share of questions with a right source among the first five results.
- **MRR@10**: mean of 1 / (rank of the first right source), 0 when it is not in the first ten.

### The question set: 30 questions written by the project owner

Save it as `docs/evaluation/questions-v1.json`. Example with one question:

```json
{
  "corpus": "corpus-v1",
  "author": "KVLMadhav",
  "questions": [
    {
      "id": "q01",
      "question": "Can I take a plane to a client who is four hours away?",
      "expect": ["handbook#travel"]
    }
  ]
}
```

`expect` holds `sheet#item` keys from the corpus file. List more than one only if each alone answers the
question. The test refuses unknown keys, empty questions and repeated ids.

Rules that keep the result meaningful:

1. Write all 30 before the first run, and do not change a question after seeing a result.
2. Ask the way a colleague would, not with the words of the source. About 10 may share words with it, about
   20 should not.
3. Use every sheet at least twice, including the tables and the boards.

### Run it

```bash
docker compose --profile embeddings up -d ollama && docker compose exec ollama ollama pull nomic-embed-text
RETRIEVAL_EVAL_QUESTIONS=$PWD/docs/evaluation/questions-v1.json \
RETRIEVAL_EVAL_OLLAMA_URL=http://127.0.0.1:11434 \
RETRIEVAL_EVAL_OUT=$PWD/docs/measurements/retrieval-v1.json pnpm eval:retrieval
```

The result file lists every failed question with its first five results. Read at least five of them.

### Pilot (not the evaluation)

16 questions written together with the corpus, to check that the harness works and to choose the similarity
floor of the new model. They were seen while tuning, so they only show that the comparison runs.
File: `docs/measurements/retrieval-pilot.json`.

| Embeddings | recall@5 | MRR@10 |
| --- | --- | --- |
| `fake-hash-256` (old) | 0.563 | 0.469 |
| `ollama:nomic-embed-text:768` (new) | 0.938 | 0.884 |

One pilot question still fails with the new model (`p08`, "A user says a paragraph disappeared"). The right item
is first by vector similarity but shares no word with the question. Reciprocal rank fusion puts items that appear
in both lists above it, and it ends at rank 7.

### Why this model

`nomic-embed-text` v1.5: 274 MB, 768 dimensions, 704 MiB of memory measured while loaded. Rejected:
`qwen3-embedding:0.6b` (639 MB) and `embeddinggemma` (622 MB) are more than twice as large for the same job.
Their retrieval quality was not measured here.

The pilot used the f16 GGUF file from Docker's `ai/nomic-embed-text-v1.5` image, because `ollama.com` was not
reachable from the test machine. `ollama pull` itself is therefore **NOT TESTED** here.

## 2. Answers: the assistant with a real model

`pnpm eval:ai` runs 15 cases with fake providers and is free. `pnpm eval:ai:real` runs the same cases against
Claude, **costs money**, and saves to `docs/measurements/ai-eval-real.json`. It needs `ANTHROPIC_API_KEY` in the
environment and has **not been run**.

Measured without a paid call: one run makes 12 model calls with 24,734 prompt characters in total (system
prompt, evidence and output schema). Prices are the list prices of 2026-12-24, per million tokens.

| Model | Input / output | Expected per answer | Expected per run | Upper limit per run |
| --- | --- | --- | --- | --- |
| `claude-opus-5-5` (project default), `claude-opus-5-6` | $4 / $20 | about $0.01 to $0.02 | about $0.10 to $0.25 | $1.00 |
| `claude-sonnet-5-6` | $2 / $10 | about $0.01 | about $0.05 to $0.13 | $0.50 |
| `claude-haiku-5-5` | $0.10 / $0.50 | under $0.001 | under $0.01 | $0.03 |

Assumptions: 3 characters per token, 300 to 1,000 output tokens per answer including thinking. The upper limit
is every call using the full 4,000 output tokens. The saved file contains the tokens that were really used.

Passing means: citation validity 1.0 (every source exists, is authorized and supports its claim) and refusal
correctness 1.0 (unsupported questions get "insufficient evidence").
