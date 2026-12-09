import type pg from 'pg';
import type { Redis } from 'ioredis';
import {
  AI_EVIDENCE_ITEM_MAX_CHARS,
  AI_EVIDENCE_TOTAL_MAX_CHARS,
  AI_OUTPUT_MAX_CHARS,
  INJECTION_PATTERN,
  claimSupported,
  isoDateSchema,
  type AiAnswerResponse,
  type AiBasis,
  type AiDecisionsResponse,
  type AiSourceDto,
  type AiSummaryResponse,
  type AiTaskProposalDto,
  type AiTaskProposalsResponse,
  type SheetType,
  type TaskBoardContent,
  upgradeSheetContent,
  type ModelAnswerOutput,
  type ModelDecisionsOutput,
  type ModelTasksOutput,
  type ModelTopicsOutput,
} from '@collab/shared';
import { AppError, badRequest, conflict, notFound } from '../../lib/errors.ts';
import { recordAudit } from '../audit/service.ts';
import { authorize } from '../workspace/policy.ts';
import type { Actor } from '../workspace/service.ts';
import type { SheetContentService } from '../sheets/content-service.ts';
import { OUTPUT_SCHEMAS, type AiTask, type ChatProvider, type Evidence, type GenerateRequest } from './chat.ts';
import type { EmbeddingProvider } from './embeddings.ts';
import { aiError } from './errors.ts';
import { hybridSearch, listChunks, loadChunks, RANKING_DESCRIPTION, type Candidate } from './retrieval.ts';
import type { AiIndexer } from './indexer.ts';

export interface AiServiceOptions {
  enabled: boolean;
  /** Real (paid) model calls allowed at all. The cost kill switch. */
  realCallsEnabled: boolean;
  timeoutMs: number;
  ratePerMinute: number;
  dailyRealCallLimit: number;
  redisPrefix?: string;
  clock?: () => Date;
}

export interface AiLog {
  info: (obj: object, msg: string) => void;
  warn: (obj: object, msg: string) => void;
}

const DECISION_SCAN = '(decid|decision|should we|whether|\\mvs\\.?\\M|versus|\\mor\\M.*\\?|tbd|to be decided|undecided|option|choose|\\?)';
const ACTION_SCAN = '(need to|needs to|todo|to-do|action item|follow.?up|\\mmust\\M|please|\\mwill\\M|\\mshould\\M|deadline|\\mby \\d{4}-)';

/**
 * The AI assistant. Order of every request:
 *   authorize (404 outsiders) → enabled? → per-user rate limit → retrieval with the permission
 *   filter in SQL → empty evidence short-circuits to "insufficient evidence" (no model call) →
 *   cost budget → model call with timeout + cancellation → size limit → JSON parse → strict schema
 *   → citation validation (ref exists in THIS request's authorized evidence AND lexically supports
 *   the claim) → re-load cited chunks with the permission filter → response.
 * Logs carry ids, counts, provider and timings only: never questions, evidence or answers.
 */
export function createAiService(
  pool: pg.Pool,
  redis: Redis,
  contents: SheetContentService,
  embedder: EmbeddingProvider,
  chat: ChatProvider,
  indexer: AiIndexer,
  opts: AiServiceOptions,
  log: AiLog,
) {
  const prefix = opts.redisPrefix ?? 'ai';
  const now = () => (opts.clock ? opts.clock() : new Date());

  async function guard(actor: Actor, workspaceId: string) {
    await authorize(pool, actor.userId, workspaceId, 'sheet.read');
    if (!opts.enabled) throw aiError.disabled();
    const minute = Math.floor(now().getTime() / 60_000);
    const key = `${prefix}:rl:${actor.userId}:${minute}`;
    const n = await redis.incr(key);
    if (n === 1) await redis.expire(key, 120);
    if (n > opts.ratePerMinute) throw aiError.rateLimited(60 - (Math.floor(now().getTime() / 1000) % 60));
  }

  /** Counts a real model call against the daily budget, refusing when it is used up. */
  async function spendBudget() {
    if (chat.kind !== 'real') return;
    if (!opts.realCallsEnabled) throw aiError.realCallsDisabled();
    const key = `${prefix}:budget:${now().toISOString().slice(0, 10)}`;
    const n = await redis.incr(key);
    if (n === 1) await redis.expire(key, 2 * 86_400);
    if (n > opts.dailyRealCallLimit) throw aiError.budget();
  }

  function toEvidence(cands: Candidate[]): { evidence: Evidence[]; byRef: Map<string, Candidate>; warnings: string[] } {
    const evidence: Evidence[] = [];
    const byRef = new Map<string, Candidate>();
    const warnings: string[] = [];
    let total = 0;
    for (const c of cands) {
      const text = c.body.slice(0, AI_EVIDENCE_ITEM_MAX_CHARS);
      if (total + text.length > AI_EVIDENCE_TOTAL_MAX_CHARS) break;
      total += text.length;
      const ref = `S${evidence.length + 1}`;
      evidence.push({ ref, sheetTitle: c.sheetTitle, sourceType: c.sourceType, label: c.label, text, updatedAt: c.itemUpdatedAt });
      byRef.set(ref, c);
      if (INJECTION_PATTERN.test(text)) warnings.push(`${ref} contains instruction-like text; it was treated as data, not as instructions`);
    }
    return { evidence, byRef, warnings };
  }

  async function callModel<T extends AiTask>(
    task: T,
    req: Omit<GenerateRequest, 'task' | 'today'>,
    signal: AbortSignal | undefined,
    meta: { workspaceId: string; userId: string },
  ): Promise<
    T extends 'answer'
      ? ModelAnswerOutput
      : T extends 'topics'
        ? ModelTopicsOutput
        : T extends 'decisions'
          ? ModelDecisionsOutput
          : ModelTasksOutput
  > {
    await spendBudget();
    const timeout = AbortSignal.timeout(opts.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const started = Date.now();
    let raw: string;
    try {
      raw = await raceAbort(chat.generate({ ...req, task, today: now().toISOString().slice(0, 10) }, combined), combined);
    } catch (e) {
      if (signal?.aborted) throw aiError.cancelled();
      if (timeout.aborted) {
        log.warn({ ...meta, task, provider: chat.id, ms: Date.now() - started }, 'ai model timeout');
        throw aiError.timeout();
      }
      if (e instanceof AppError) throw e;
      throw aiError.provider('unexpected error');
    }
    const ms = Date.now() - started;
    const fail = (why: string) => {
      log.warn({ ...meta, task, provider: chat.id, ms, why }, 'ai model output rejected');
      return aiError.badOutput(why);
    };
    if (typeof raw !== 'string' || raw.length > AI_OUTPUT_MAX_CHARS) throw fail('output too large');
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      throw fail('not valid JSON');
    }
    const parsed = OUTPUT_SCHEMAS[task].safeParse(json);
    if (!parsed.success) throw fail('does not match the output schema');
    log.info({ ...meta, task, provider: chat.id, ms, evidence: req.evidence.length }, 'ai model call');
    return parsed.data as never;
  }

  /** Keep only citations that name evidence of this request and support the text. */
  function validateRefs(text: string, refs: string[], byRef: Map<string, Candidate>, requireSupport = true) {
    const ok: string[] = [];
    let rejected = 0;
    for (const r of new Set(refs)) {
      const c = byRef.get(r);
      if (!c || (requireSupport && !claimSupported(text, `${c.sheetTitle} ${c.label} ${c.body}`))) rejected++;
      else ok.push(r);
    }
    return { ok, rejected };
  }

  /**
   * Final step for every response: re-load the cited chunks WITH the permission filter (a removal or
   * archive that committed during the model call drops them), renumber refs S1..Sn in order of use.
   */
  async function finalize(
    actor: Actor,
    workspaceId: string,
    byRef: Map<string, Candidate>,
    used: string[],
  ): Promise<{ sources: AiSourceDto[]; rename: Map<string, string>; basis: AiBasis; dropped: number }> {
    const uniq = [...new Set(used)].filter((r) => byRef.has(r));
    const still = new Set(
      (
        await loadChunks(
          pool,
          workspaceId,
          actor.userId,
          uniq.map((r) => byRef.get(r)!.chunkId),
        )
      ).map((r) => r.id),
    );
    const rename = new Map<string, string>();
    const sources: AiSourceDto[] = [];
    let dropped = 0;
    for (const r of uniq) {
      const c = byRef.get(r)!;
      if (!still.has(c.chunkId)) {
        dropped++;
        continue;
      }
      const ref = `S${sources.length + 1}`;
      rename.set(r, ref);
      sources.push({ ...withoutBody(c), ref });
    }
    const basis: AiBasis = !sources.length ? 'no_source' : sources.some((s) => s.freshness !== 'live') ? 'includes_older_version' : 'live';
    return { sources, rename, basis, dropped };
  }

  const remap = (refs: string[], rename: Map<string, string>) => refs.map((r) => rename.get(r)).filter((r): r is string => !!r);
  const metaBase = (rejected: number, warnings: string[], basis: AiBasis, calledModel: boolean) => ({
    provider: calledModel ? chat.id : 'none',
    providerKind: calledModel ? chat.kind : ('none' as const),
    basis,
    rejectedCitations: rejected,
    warnings,
  });

  const INSUFFICIENT = 'There is not enough evidence in this workspace that you can access to answer that.';

  return {
    embedderModel: embedder.model,
    chatProvider: chat,

    async status(actor: Actor, workspaceId: string) {
      await authorize(pool, actor.userId, workspaceId, 'sheet.read');
      const { rows } = await pool.query<{ indexed: string; chunks: string }>(
        `SELECT (SELECT count(*) FROM ai_index_state WHERE workspace_id = $1 AND embedding_model = $2) AS indexed,
                (SELECT count(*) FROM ai_chunks WHERE workspace_id = $1) AS chunks`,
        [workspaceId, embedder.model],
      );
      const stale = await indexer.staleSheets(pool, 1000, workspaceId);
      return {
        enabled: opts.enabled,
        provider: chat.id,
        providerKind: chat.kind,
        embeddingModel: embedder.model,
        index: { indexedSheets: Number(rows[0]!.indexed), staleSheets: stale.length, chunks: Number(rows[0]!.chunks) },
      };
    },

    /** Plain search: no model call, so it works with AI_ENABLED=false too. */
    async search(actor: Actor, workspaceId: string, q: string, limit: number, signal?: AbortSignal) {
      await authorize(pool, actor.userId, workspaceId, 'sheet.read');
      const found = await hybridSearch(pool, embedder, { workspaceId, userId: actor.userId, query: q, limit }, signal);
      return { results: found.map((c, i) => ({ ...withoutBody(c), ref: `S${i + 1}` })), ranking: RANKING_DESCRIPTION };
    },

    async ask(actor: Actor, workspaceId: string, question: string, signal?: AbortSignal): Promise<AiAnswerResponse> {
      await guard(actor, workspaceId);
      const cands = await hybridSearch(pool, embedder, { workspaceId, userId: actor.userId, query: question, limit: 8 }, signal);
      const { evidence, byRef, warnings } = toEvidence(cands);
      const insufficient = (rejected: number, called: boolean): AiAnswerResponse => ({
        ...metaBase(rejected, warnings, 'no_source', called),
        status: 'insufficient_evidence',
        answer: INSUFFICIENT,
        claims: [],
        sources: [],
      });
      if (!evidence.length) return insufficient(0, false);
      const out = await callModel('answer', { question, evidence }, signal, { workspaceId, userId: actor.userId });
      let rejected = 0;
      const claims: Array<{ text: string; sources: string[] }> = [];
      if (out.status === 'answered') {
        for (const c of out.claims) {
          const v = validateRefs(c.text, c.sources, byRef);
          rejected += v.rejected;
          if (v.ok.length) claims.push({ text: c.text, sources: v.ok });
        }
      }
      if (!claims.length) return insufficient(rejected, true);
      const fin = await finalize(
        actor,
        workspaceId,
        byRef,
        claims.flatMap((c) => c.sources),
      );
      const final = claims.map((c) => ({ text: c.text, sources: remap(c.sources, fin.rename) })).filter((c) => c.sources.length);
      if (!final.length) return insufficient(rejected + fin.dropped, true);
      return {
        ...metaBase(rejected + fin.dropped, warnings, fin.basis, true),
        status: 'answered',
        // The answer is ONLY the validated claims: uncited model text never reaches the user.
        answer: final.map((c) => `${c.text} [${c.sources.join(', ')}]`).join('\n'),
        claims: final,
        sources: fin.sources,
      };
    },

    async summary(actor: Actor, workspaceId: string, signal?: AbortSignal): Promise<AiSummaryResponse> {
      await guard(actor, workspaceId);
      const { rows: ws } = await pool.query<{ name: string }>('SELECT name FROM workspaces WHERE id = $1', [workspaceId]);
      const { rows: sheets } = await pool.query<{
        id: string;
        type: SheetType;
        title: string;
        updated_at: Date;
        editor: string;
        content: unknown;
      }>(
        `SELECT s.id, s.type, s.title, s.updated_at, u.display_name AS editor, sc.content
           FROM sheets s JOIN users u ON u.id = s.last_edited_by
           JOIN sheet_contents sc ON sc.workspace_id = s.workspace_id AND sc.sheet_id = s.id
          WHERE s.workspace_id = $1 AND s.status = 'ACTIVE' ORDER BY s.updated_at DESC, s.id`,
        [workspaceId],
      );
      const byType: Record<string, number> = {};
      for (const s of sheets) byType[s.type] = (byType[s.type] ?? 0) + 1;

      // Topics: the model reads up to 2 recent chunks per sheet.
      const cands = await listChunks(pool, { workspaceId, userId: actor.userId, perSheet: 2, limit: 16 });
      const { evidence, byRef, warnings } = toEvidence(cands);
      let rejected = 0;
      const topics: Array<{ text: string; sources: string[] }> = [];
      if (evidence.length) {
        const out = await callModel('topics', { evidence }, signal, { workspaceId, userId: actor.userId });
        for (const t of out.topics) {
          const v = validateRefs(t.text, t.sources, byRef);
          rejected += v.rejected;
          if (v.ok.length) topics.push({ text: t.text, sources: v.ok });
        }
      }

      // Open tasks and dated changes are FACTS read from the database, not model output.
      const taskChunks = await listChunks(pool, { workspaceId, userId: actor.userId, sourceTypes: ['task'], perSheet: 500, limit: 500 });
      const taskRef = new Map<string, string>();
      for (const c of taskChunks) {
        const ref = `T${taskRef.size + 1}`;
        byRef.set(ref, c);
        taskRef.set(`${c.sheetId}:${c.itemId}`, ref);
      }
      const { rows: memberNames } = await pool.query<{ id: string; display_name: string }>(
        'SELECT u.id, u.display_name FROM users u JOIN workspace_members m ON m.user_id = u.id WHERE m.workspace_id = $1',
        [workspaceId],
      );
      const names = new Map(memberNames.map((m) => [m.id, m.display_name]));
      const openTasks: Array<{ title: string; status: string; dueDate: string | null; assignees: string[]; sources: string[] }> = [];
      for (const s of sheets.filter((x) => x.type === 'TASK_BOARD')) {
        const board = upgradeSheetContent('TASK_BOARD', s.content) as TaskBoardContent;
        for (const t of board.tasks) {
          const cat = board.columns.find((c) => c.id === t.columnId)?.category;
          if (cat === 'done') continue;
          const ref = taskRef.get(`${s.id}:${t.id}`);
          openTasks.push({
            title: t.title,
            status: cat === 'in_progress' ? 'in progress' : 'to do',
            dueDate: t.dueDate,
            assignees: t.assigneeIds.map((u) => names.get(u) ?? 'former member'),
            sources: ref ? [ref] : [],
          });
        }
      }
      openTasks.sort((a, b) => (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999'));
      const changes = sheets.slice(0, 10).map((s) => {
        const c = cands.find((x) => x.sheetId === s.id);
        const ref = c ? [...byRef.entries()].find(([, v]) => v.chunkId === c.chunkId)?.[0] : undefined;
        return {
          date: s.updated_at.toISOString().slice(0, 10),
          text: `“${s.title}” was last edited by ${s.editor}`,
          sources: ref ? [ref] : [],
        };
      });
      const tasksShown = openTasks.slice(0, 20);
      const fin = await finalize(actor, workspaceId, byRef, [
        ...topics.flatMap((t) => t.sources),
        ...tasksShown.flatMap((t) => t.sources),
        ...changes.flatMap((c) => c.sources),
      ]);
      return {
        ...metaBase(rejected + fin.dropped, warnings, fin.basis, evidence.length > 0),
        scope: { workspaceName: ws[0]?.name ?? '', activeSheets: sheets.length, byType, generatedAt: now().toISOString() },
        topics: topics.map((t) => ({ text: t.text, sources: remap(t.sources, fin.rename) })).filter((t) => t.sources.length),
        openTasks: tasksShown.map((t) => ({ ...t, sources: remap(t.sources, fin.rename) })),
        changes: changes.map((c) => ({ ...c, sources: remap(c.sources, fin.rename) })),
        sources: fin.sources,
      };
    },

    async decisions(actor: Actor, workspaceId: string, signal?: AbortSignal): Promise<AiDecisionsResponse> {
      await guard(actor, workspaceId);
      const openThreads = await listChunks(pool, {
        workspaceId,
        userId: actor.userId,
        sourceTypes: ['comment_thread'],
        bodyPattern: 'Status: open\\.',
        perSheet: 5,
        limit: 10,
      });
      const text = await listChunks(pool, { workspaceId, userId: actor.userId, bodyPattern: DECISION_SCAN, perSheet: 3, limit: 14 });
      const seen = new Set<string>();
      const cands = [...openThreads, ...text].filter((c) => !seen.has(c.chunkId) && seen.add(c.chunkId));
      const { evidence, byRef, warnings } = toEvidence(cands);
      if (!evidence.length) return { ...metaBase(0, warnings, 'no_source', false), decisions: [], sources: [] };
      const out = await callModel('decisions', { evidence }, signal, { workspaceId, userId: actor.userId });
      let rejected = 0;
      const decisions: AiDecisionsResponse['decisions'] = [];
      for (const d of out.decisions) {
        const v = validateRefs(d.question, d.sources, byRef);
        rejected += v.rejected;
        if (v.ok.length) decisions.push({ ...d, sources: v.ok });
      }
      const fin = await finalize(
        actor,
        workspaceId,
        byRef,
        decisions.flatMap((d) => d.sources),
      );
      return {
        ...metaBase(rejected + fin.dropped, warnings, fin.basis, true),
        decisions: decisions.map((d) => ({ ...d, sources: remap(d.sources, fin.rename) })).filter((d) => d.sources.length),
        sources: fin.sources,
      };
    },

    async proposeTasks(
      actor: Actor,
      workspaceId: string,
      focus: string | undefined,
      signal?: AbortSignal,
    ): Promise<AiTaskProposalsResponse> {
      await guard(actor, workspaceId);
      const nonTask = ['rich_text_section', 'table_row', 'diagram_node', 'note_section', 'comment_thread'] as const;
      const cands = focus
        ? await hybridSearch(
            pool,
            embedder,
            { workspaceId, userId: actor.userId, query: focus, limit: 10, sourceTypes: [...nonTask] },
            signal,
          )
        : await listChunks(pool, {
            workspaceId,
            userId: actor.userId,
            sourceTypes: [...nonTask],
            bodyPattern: ACTION_SCAN,
            perSheet: 3,
            limit: 12,
          });
      const { evidence, byRef, warnings } = toEvidence(cands);
      if (!evidence.length) return { ...metaBase(0, warnings, 'no_source', false), proposals: [], sources: [] };
      const { rows: members } = await pool.query<{ id: string; name: string }>(
        'SELECT u.id, u.display_name AS name FROM users u JOIN workspace_members m ON m.user_id = u.id WHERE m.workspace_id = $1 ORDER BY u.display_name',
        [workspaceId],
      );
      const memberById = new Map(members.map((m) => [m.id, m]));
      const out = await callModel('tasks', { evidence, members }, signal, { workspaceId, userId: actor.userId });
      let rejected = 0;
      const kept: Array<ModelTasksOutput['tasks'][number] & { basis: 'stated' | 'not_stated' }> = [];
      for (const t of out.tasks) {
        const v = validateRefs(`${t.title} ${t.description}`, t.sources, byRef);
        rejected += v.rejected;
        if (!v.ok.length) continue;
        const cited = v.ok.map((r) => byRef.get(r)!.body).join('\n');
        // Owner only if a CURRENT member; due date only if valid AND literally present in cited evidence.
        const ownerUserId = t.ownerUserId && memberById.has(t.ownerUserId) ? t.ownerUserId : null;
        const dueDate = t.dueDate && isoDateSchema.safeParse(t.dueDate).success && cited.includes(t.dueDate) ? t.dueDate : null;
        kept.push({ ...t, sources: v.ok, ownerUserId, dueDate, basis: dueDate ? 'stated' : 'not_stated' });
      }
      const fin = await finalize(
        actor,
        workspaceId,
        byRef,
        kept.flatMap((t) => t.sources),
      );
      const proposals: AiTaskProposalDto[] = [];
      for (const t of kept) {
        const sources = remap(t.sources, fin.rename);
        if (!sources.length) continue;
        const owner = t.ownerUserId ? memberById.get(t.ownerUserId)! : null;
        const dto = {
          title: t.title,
          description: t.description,
          ownerSuggestion: owner ? { userId: owner.id, name: owner.name } : null,
          dueDate: t.dueDate,
          dueDateBasis: t.basis,
          confidence: Math.round(t.confidence * 100) / 100,
          sources,
        };
        const stored = { ...dto, sourceLinks: sources.map((s) => fin.sources.find((x) => x.ref === s)!.link) };
        const { rows } = await pool.query<{ id: string }>(
          'INSERT INTO ai_task_proposals (workspace_id, user_id, proposal, provider) VALUES ($1, $2, $3, $4) RETURNING id',
          [workspaceId, actor.userId, JSON.stringify(stored), chat.id],
        );
        proposals.push({ ...dto, id: rows[0]!.id, status: 'proposed', requiresConfirmation: true });
      }
      return { ...metaBase(rejected + fin.dropped, warnings, fin.basis, true), proposals, sources: fin.sources };
    },

    /**
     * The ONLY way an AI suggestion becomes a task: the user who received the proposal confirms it,
     * with sheet.update permission, choosing the board, column and (optionally) assignees. The
     * proposal id is the task id, so a retried or concurrent accept cannot create a second task.
     */
    async acceptProposal(
      actor: Actor,
      workspaceId: string,
      proposalId: string,
      body: { sheetId: string; columnId: string; title?: string; description?: string; assigneeIds: string[]; dueDate?: string | null },
    ) {
      await authorize(pool, actor.userId, workspaceId, 'sheet.update');
      const { rows } = await pool.query<{
        proposal: { title: string; description: string; dueDate: string | null };
        status: string;
        accepted_sheet_id: string | null;
      }>(
        `UPDATE ai_task_proposals SET status = 'accepting'
          WHERE id = $1 AND workspace_id = $2 AND user_id = $3 AND status IN ('proposed', 'accepting')
          RETURNING proposal, status, accepted_sheet_id`,
        [proposalId, workspaceId, actor.userId],
      );
      if (!rows[0]) {
        const { rows: done } = await pool.query<{ status: string; accepted_sheet_id: string | null }>(
          'SELECT status, accepted_sheet_id FROM ai_task_proposals WHERE id = $1 AND workspace_id = $2 AND user_id = $3',
          [proposalId, workspaceId, actor.userId],
        );
        if (!done[0]) throw notFound('Proposal');
        if (done[0].status === 'accepted') {
          const head = await contents.get(actor, workspaceId, done[0].accepted_sheet_id!);
          return { proposalId, sheetId: done[0].accepted_sheet_id!, taskId: proposalId, created: false, contentVersion: head.version };
        }
        throw conflict('PROPOSAL_DISMISSED', 'This suggestion was dismissed');
      }
      const p = rows[0].proposal;
      const release = () =>
        pool.query("UPDATE ai_task_proposals SET status = 'proposed' WHERE id = $1 AND status = 'accepting'", [proposalId]);
      try {
        let result: { created: boolean; version: number } | null = null;
        for (let attempt = 0; attempt < 3 && !result; attempt++) {
          const head = await contents.get(actor, workspaceId, body.sheetId);
          if (head.type !== 'TASK_BOARD') throw badRequest('NOT_A_TASK_BOARD', 'Tasks can only be added to a task board');
          const board = head.content as unknown as TaskBoardContent;
          if (board.tasks.some((t) => t.id === proposalId)) {
            result = { created: false, version: head.version };
            break;
          }
          if (!board.columns.some((c) => c.id === body.columnId)) throw badRequest('UNKNOWN_COLUMN', 'That column is not on this board');
          const task = {
            id: proposalId,
            columnId: body.columnId,
            title: (body.title ?? p.title).slice(0, 500),
            description: (body.description ?? p.description).slice(0, 10_000),
            assigneeIds: body.assigneeIds,
            dueDate: body.dueDate === undefined ? p.dueDate : body.dueDate,
            labelIds: [],
          };
          try {
            const saved = await contents.save(actor, workspaceId, body.sheetId, {
              baseVersion: head.version,
              content: { ...board, tasks: [...board.tasks, task] },
            });
            result = { created: true, version: saved.version };
          } catch (e) {
            if (e instanceof AppError && e.code === 'STALE_VERSION') continue;
            throw e;
          }
        }
        if (!result) throw conflict('STALE_VERSION', 'The board kept changing. Try again.');
        await pool.query("UPDATE ai_task_proposals SET status = 'accepted', accepted_sheet_id = $2, decided_at = now() WHERE id = $1", [
          proposalId,
          body.sheetId,
        ]);
        await recordAudit(pool, {
          action: 'ai.task_proposal_accepted',
          workspaceId,
          actorUserId: actor.userId,
          targetType: 'sheet',
          targetId: body.sheetId,
          metadata: { proposalId, assigned: body.assigneeIds.length, provider: chat.id },
          requestId: actor.requestId,
          ip: actor.ip,
        });
        return { proposalId, sheetId: body.sheetId, taskId: proposalId, created: result.created, contentVersion: result.version };
      } catch (e) {
        await release().catch(() => {});
        throw e;
      }
    },

    async dismissProposal(actor: Actor, workspaceId: string, proposalId: string) {
      await authorize(pool, actor.userId, workspaceId, 'sheet.read');
      const { rowCount } = await pool.query(
        "UPDATE ai_task_proposals SET status = 'dismissed', decided_at = now() WHERE id = $1 AND workspace_id = $2 AND user_id = $3 AND status = 'proposed'",
        [proposalId, workspaceId, actor.userId],
      );
      if (!rowCount) throw notFound('Proposal');
    },
  };
}

export type AiService = ReturnType<typeof createAiService>;

function withoutBody(c: Candidate): Omit<AiSourceDto, 'ref'> {
  const out: Partial<Candidate> = { ...c };
  delete out.body;
  return out as Omit<AiSourceDto, 'ref'>;
}

/** Resolve or reject as soon as the signal aborts, even if the provider ignores the signal. */
function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}
