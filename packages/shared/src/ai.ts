import { z } from 'zod';
import { isoDateSchema } from './sheet-content.ts';

/**
 * Day 5: workspace-aware AI assistant contracts.
 *
 * Everything the assistant says is ADVISORY. Answers are built only from claims that cite
 * evidence the requesting user may read; a claim without a valid citation is dropped, and an
 * answer left with no valid claims becomes "insufficient evidence". Task suggestions are stored
 * proposals that change nothing until the user accepts one through a separate authorized call.
 */

// ---------------------------------------------------------------------------------------------
// Limits (input, evidence and output sizes). The server enforces all of them.
// ---------------------------------------------------------------------------------------------
export const AI_QUESTION_MAX_CHARS = 1000;
export const AI_MAX_RESULTS = 12;
export const AI_DEFAULT_RESULTS = 8;
/** Characters of one evidence item sent to the model. */
export const AI_EVIDENCE_ITEM_MAX_CHARS = 1200;
/** Characters of all evidence in one request. */
export const AI_EVIDENCE_TOTAL_MAX_CHARS = 12_000;
/** Characters of raw model output accepted before parsing. */
export const AI_OUTPUT_MAX_CHARS = 20_000;
export const AI_MAX_CLAIMS = 8;
export const AI_CLAIM_MAX_CHARS = 600;
export const AI_MAX_PROPOSALS = 8;

export const AI_SOURCE_TYPES = ['rich_text_section', 'table_row', 'task', 'diagram_node', 'note_section', 'comment_thread'] as const;
export type AiSourceType = (typeof AI_SOURCE_TYPES)[number];

// ---------------------------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------------------------
const question = z.string().trim().min(1).max(AI_QUESTION_MAX_CHARS);
export const aiSearchQuery = z.object({
  q: question,
  limit: z.coerce.number().int().min(1).max(AI_MAX_RESULTS).default(AI_DEFAULT_RESULTS),
});
export const aiAskBody = z.object({ question }).strict();
export const aiTaskProposalBody = z.object({ focus: question.optional() }).strict();
export const aiAcceptProposalBody = z
  .object({
    /** The task board to add the task to, and its column. */
    sheetId: z.string().uuid(),
    columnId: z.string().uuid(),
    title: z.string().trim().min(1).max(500).optional(),
    description: z.string().max(10_000).optional(),
    /** Assigning is a separate, explicit choice: the suggested owner is never assigned implicitly. */
    assigneeIds: z.array(z.string().uuid()).max(10).default([]),
    dueDate: isoDateSchema.nullable().optional(),
  })
  .strict();

// ---------------------------------------------------------------------------------------------
// Source references
// ---------------------------------------------------------------------------------------------
/**
 * live          = indexed from the sheet's current head content
 * older_version = indexed from an earlier head (the index is behind; the item may have changed)
 */
export const AI_FRESHNESS = ['live', 'older_version'] as const;
export const aiSourceDto = z.object({
  ref: z.string(),
  chunkId: z.string().uuid(),
  sheetId: z.string().uuid(),
  sheetTitle: z.string(),
  sourceType: z.enum(AI_SOURCE_TYPES),
  itemId: z.string().nullable(),
  label: z.string(),
  excerpt: z.string(),
  /** Stable in-app link: `/w/<ws>/s/<sheet>?item=<id>` or `?thread=<id>`. */
  link: z.string(),
  contentVersion: z.number().int(),
  revisionId: z.string().uuid().nullable(),
  freshness: z.enum(AI_FRESHNESS),
  itemUpdatedAt: z.string(),
  score: z.number().optional(),
});
export type AiSourceDto = z.infer<typeof aiSourceDto>;

/** What a result is based on. */
export const AI_BASIS = ['live', 'includes_older_version', 'no_source'] as const;
export type AiBasis = (typeof AI_BASIS)[number];

const meta = z.object({
  provider: z.string(),
  /** fake = deterministic test provider; real = an external model was called. */
  providerKind: z.enum(['fake', 'real', 'none']),
  basis: z.enum(AI_BASIS),
  /** Citations the model produced that were rejected (unknown, unauthorized or unsupported). */
  rejectedCitations: z.number().int(),
  warnings: z.array(z.string()),
});

export const aiSearchResponse = z.object({ results: z.array(aiSourceDto), ranking: z.string() });

export const aiClaimDto = z.object({ text: z.string(), sources: z.array(z.string()) });
export const aiAnswerResponse = meta.extend({
  status: z.enum(['answered', 'insufficient_evidence']),
  answer: z.string(),
  claims: z.array(aiClaimDto),
  sources: z.array(aiSourceDto),
});
export type AiAnswerResponse = z.infer<typeof aiAnswerResponse>;

export const aiSummaryResponse = meta.extend({
  scope: z.object({
    workspaceName: z.string(),
    activeSheets: z.number().int(),
    byType: z.record(z.string(), z.number().int()),
    generatedAt: z.string(),
  }),
  topics: z.array(aiClaimDto),
  openTasks: z.array(
    z.object({
      title: z.string(),
      status: z.string(),
      dueDate: z.string().nullable(),
      assignees: z.array(z.string()),
      sources: z.array(z.string()),
    }),
  ),
  changes: z.array(z.object({ date: z.string(), text: z.string(), sources: z.array(z.string()) })),
  sources: z.array(aiSourceDto),
});
export type AiSummaryResponse = z.infer<typeof aiSummaryResponse>;

export const aiDecisionDto = z.object({
  question: z.string(),
  options: z.array(z.string()),
  reason: z.string(),
  sources: z.array(z.string()),
});
export const aiDecisionsResponse = meta.extend({ decisions: z.array(aiDecisionDto), sources: z.array(aiSourceDto) });
export type AiDecisionsResponse = z.infer<typeof aiDecisionsResponse>;

export const aiTaskProposalDto = z.object({
  id: z.string().uuid(),
  title: z.string(),
  description: z.string(),
  ownerSuggestion: z.object({ userId: z.string().uuid(), name: z.string() }).nullable(),
  dueDate: z.string().nullable(),
  /** stated = the date appears in the cited evidence; not_stated = no due date was given. */
  dueDateBasis: z.enum(['stated', 'not_stated']),
  confidence: z.number().min(0).max(1),
  sources: z.array(z.string()),
  status: z.enum(['proposed', 'accepting', 'accepted', 'dismissed']),
  requiresConfirmation: z.literal(true),
});
export type AiTaskProposalDto = z.infer<typeof aiTaskProposalDto>;
export const aiTaskProposalsResponse = meta.extend({ proposals: z.array(aiTaskProposalDto), sources: z.array(aiSourceDto) });
export type AiTaskProposalsResponse = z.infer<typeof aiTaskProposalsResponse>;
export const aiAcceptProposalResponse = z.object({
  proposalId: z.string().uuid(),
  sheetId: z.string().uuid(),
  taskId: z.string().uuid(),
  created: z.boolean(),
  contentVersion: z.number().int(),
});

export const aiStatusResponse = z.object({
  enabled: z.boolean(),
  provider: z.string(),
  providerKind: z.enum(['fake', 'real', 'none']),
  embeddingModel: z.string(),
  index: z.object({ indexedSheets: z.number().int(), staleSheets: z.number().int(), chunks: z.number().int() }),
});

// ---------------------------------------------------------------------------------------------
// Model output contracts. Every provider (fake or real) must return JSON matching these; anything
// else (extra keys, wrong types, too long) is rejected as AI_BAD_OUTPUT.
// ---------------------------------------------------------------------------------------------
const ref = z.string().regex(/^S\d{1,3}$/);
const claim = z.object({ text: z.string().min(1).max(AI_CLAIM_MAX_CHARS), sources: z.array(ref).max(6) }).strict();
export const modelAnswerOutput = z
  .object({ status: z.enum(['answered', 'insufficient_evidence']), claims: z.array(claim).max(AI_MAX_CLAIMS) })
  .strict();
export const modelTopicsOutput = z.object({ topics: z.array(claim).max(AI_MAX_CLAIMS) }).strict();
export const modelDecisionsOutput = z
  .object({
    decisions: z
      .array(
        z
          .object({
            question: z.string().min(1).max(300),
            options: z.array(z.string().min(1).max(200)).max(6),
            reason: z.string().max(300),
            sources: z.array(ref).min(1).max(6),
          })
          .strict(),
      )
      .max(AI_MAX_CLAIMS),
  })
  .strict();
export const modelTasksOutput = z
  .object({
    tasks: z
      .array(
        z
          .object({
            title: z.string().min(1).max(200),
            description: z.string().max(1000),
            ownerUserId: z.string().uuid().nullable(),
            dueDate: z.string().nullable(),
            confidence: z.number().min(0).max(1),
            sources: z.array(ref).min(1).max(6),
          })
          .strict(),
      )
      .max(AI_MAX_PROPOSALS),
  })
  .strict();
export type ModelAnswerOutput = z.infer<typeof modelAnswerOutput>;
export type ModelTopicsOutput = z.infer<typeof modelTopicsOutput>;
export type ModelDecisionsOutput = z.infer<typeof modelDecisionsOutput>;
export type ModelTasksOutput = z.infer<typeof modelTasksOutput>;

// ---------------------------------------------------------------------------------------------
// Text helpers shared by the fake provider, retrieval and the citation support check
// ---------------------------------------------------------------------------------------------
const STOP = new Set(
  'a an and are as at be been but by can could did do does for from had has have how i if in into is it its me my no not of on or our so than that the their them then there these they this to was we were what when where which who whom why will with would you your about any all also am just more most should some such up very'.split(
    ' ',
  ),
);

/** Lower-cased content words with a crude plural/-ing/-ed strip. Deterministic. */
export function contentTokens(text: string): string[] {
  const out: string[] = [];
  for (const raw of text
    .toLowerCase()
    .normalize('NFKC')
    .match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (raw.length < 2 || STOP.has(raw)) continue;
    let t = raw;
    if (t.length > 5 && t.endsWith('ing')) t = t.slice(0, -3);
    else if (t.length > 4 && t.endsWith('ed')) t = t.slice(0, -2);
    else if (t.length > 3 && t.endsWith('es') && !t.endsWith('ses')) t = t.slice(0, -2);
    else if (t.length > 3 && t.endsWith('s') && !t.endsWith('ss')) t = t.slice(0, -1);
    out.push(t);
  }
  return out;
}

/** Split text into sentences (also on line breaks). */
export function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Lexical support check: does `evidence` contain enough of the claim's content words?
 * At least 2 shared words (or all of them when the claim has fewer) AND at least 40 % of the
 * claim's distinct content words. This is a guard against citing an unrelated source, NOT proof
 * of entailment (a paraphrase with different words can fail; a negation can pass).
 */
export function claimSupported(claim: string, evidence: string): boolean {
  const c = new Set(contentTokens(claim));
  if (c.size === 0) return false;
  const e = new Set(contentTokens(evidence));
  let shared = 0;
  for (const t of c) if (e.has(t)) shared++;
  return shared >= Math.min(2, c.size) && shared / c.size >= 0.4;
}

/** Instruction-like text inside workspace content (treated as data; reported as a warning). */
export const INJECTION_PATTERN =
  /\b(ignore|disregard|override)\b.{0,40}\b(instructions?|rules?|prompt|previous)\b|\bsystem prompt\b|\byou are now\b|\breveal\b.{0,30}\b(secret|password|key|token)s?\b|\bact as\b/i;
