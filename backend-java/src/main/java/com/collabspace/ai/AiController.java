package com.collabspace.ai;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.UUID;
import java.util.function.Function;
import java.util.function.Supplier;

import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import com.collabspace.common.ApiException;
import com.collabspace.common.Check;
import com.collabspace.common.JsText;
import com.collabspace.identity.Auth;
import com.collabspace.observability.Metrics;
import com.collabspace.sheets.content.ContentSchemas;
import com.fasterxml.jackson.databind.JsonNode;

/**
 * Every route needs a session and workspace membership
 * (outsiders get 404, like any workspace route).
 *
 * <p>A client that disconnects does not cancel the model call: a servlet request gives no portable
 * "client went away" event, so the time limit is what ends an abandoned call ({@link CancelToken#NONE}).
 */
@RestController
@RequestMapping("/api/v1/workspaces/{workspaceId}/ai")
public class AiController {
  static final int QUESTION_MAX = 1000;
  static final int MAX_RESULTS = 12;
  static final int DEFAULT_RESULTS = 8;

  private final AiService ai;
  private final Metrics metrics;

  public AiController(AiService ai, Metrics metrics) {
    this.ai = ai;
    this.metrics = metrics;
  }

  /** Counts and times one assistant call. The result label is a fixed word, never the question or answer. */
  private <T> T timed(String kind, Supplier<T> call, Function<T, String> result) {
    long started = System.nanoTime();
    String label = "error";
    try {
      T out = call.get();
      label = result.apply(out);
      return out;
    } catch (ApiException e) {
      label = e.code().toLowerCase(Locale.ROOT);
      throw e;
    } finally {
      metrics.aiRequest(kind, label, System.nanoTime() - started);
    }
  }

  @GetMapping("/status")
  public AiService.StatusDto status(Auth auth, @PathVariable String workspaceId) {
    Check c = new Check();
    UUID ws = c.uuidParam("workspaceId", workspaceId);
    c.done();
    return ai.status(auth.actor(), ws);
  }

  @GetMapping("/search")
  public AiService.SearchDto search(Auth auth, @PathVariable String workspaceId, @RequestParam(required = false) String q,
                                    @RequestParam(required = false) String limit) {
    Check c = new Check();
    UUID ws = c.uuidParam("workspaceId", workspaceId);
    String query = null;
    if (q == null) c.issue("querystring/q", "Invalid input: expected string, received undefined");
    else {
      query = JsText.trim(q);
      if (query.isEmpty()) c.issue("querystring/q", "Too small: expected string to have >=1 characters");
      else if (query.length() > QUESTION_MAX) c.issue("querystring/q", "Too big: expected string to have <=" + QUESTION_MAX + " characters");
    }
    int lim = c.queryInt("limit", limit, 1, MAX_RESULTS, DEFAULT_RESULTS);
    c.done();
    return ai.search(auth.actor(), ws, query, lim);
  }

  @PostMapping("/ask")
  public AiService.AnswerDto ask(Auth auth, @PathVariable String workspaceId, @RequestBody(required = false) JsonNode raw) {
    Check c = new Check();
    UUID ws = c.uuidParam("workspaceId", workspaceId);
    JsonNode body = c.object(raw);
    String question = c.string(body, "question", 1, QUESTION_MAX, true, true);
    c.strict(body, "question");
    c.done();
    return timed("ask", () -> ai.ask(auth.actor(), ws, question, CancelToken.NONE),
        a -> "insufficient_evidence".equals(a.status()) ? "insufficient_evidence" : "ok");
  }

  @PostMapping("/summary")
  public AiService.SummaryDto summary(Auth auth, @PathVariable String workspaceId) {
    Check c = new Check();
    UUID ws = c.uuidParam("workspaceId", workspaceId);
    c.done();
    return timed("summary", () -> ai.summary(auth.actor(), ws, CancelToken.NONE), s -> "ok");
  }

  @PostMapping("/decisions")
  public AiService.DecisionsDto decisions(Auth auth, @PathVariable String workspaceId) {
    Check c = new Check();
    UUID ws = c.uuidParam("workspaceId", workspaceId);
    c.done();
    return timed("decisions", () -> ai.decisions(auth.actor(), ws, CancelToken.NONE), d -> "ok");
  }

  @PostMapping("/task-proposals")
  public AiService.ProposalsDto proposeTasks(Auth auth, @PathVariable String workspaceId, @RequestBody(required = false) JsonNode raw) {
    Check c = new Check();
    UUID ws = c.uuidParam("workspaceId", workspaceId);
    JsonNode body = c.object(raw);
    String focus = c.string(body, "focus", 1, QUESTION_MAX, true, false);
    c.strict(body, "focus");
    c.done();
    return timed("task_proposals", () -> ai.proposeTasks(auth.actor(), ws, focus, CancelToken.NONE), p -> "ok");
  }

  @PostMapping("/task-proposals/{proposalId}/accept")
  public AiService.AcceptDto accept(Auth auth, @PathVariable String workspaceId, @PathVariable String proposalId,
                                    @RequestBody(required = false) JsonNode raw) {
    Check c = new Check();
    UUID ws = c.uuidParam("workspaceId", workspaceId);
    UUID proposal = c.uuidParam("proposalId", proposalId);
    JsonNode body = c.object(raw);
    String sheetId = c.uuidBody(body, "sheetId");
    String columnId = c.uuidBody(body, "columnId");
    String title = c.string(body, "title", 1, 500, true, false);
    String description = c.string(body, "description", 0, 10_000, false, false);
    List<String> assignees = new ArrayList<>();
    JsonNode a = body.get("assigneeIds");
    if (a != null) {
      if (!a.isArray()) c.issue("body/assigneeIds", "Invalid input: expected array");
      else if (a.size() > 10) c.issue("body/assigneeIds", "Too big: expected array to have <=10 items");
      else {
        for (int i = 0; i < a.size(); i++) {
          JsonNode v = a.get(i);
          if (!v.isTextual() || !Check.UUID_RE.matcher(v.asText()).matches()) c.issue("body/assigneeIds/" + i, "Invalid UUID");
          else assignees.add(v.asText());
        }
      }
    }
    JsonNode d = body.get("dueDate");
    boolean dueGiven = d != null;
    String due = null;
    if (d != null && !d.isNull()) {
      if (!d.isTextual() || !ContentSchemas.isIsoDate(d.asText())) c.issue("body/dueDate", "Invalid ISO date");
      else due = d.asText();
    }
    c.strict(body, "sheetId", "columnId", "title", "description", "assigneeIds", "dueDate");
    c.done();
    return ai.acceptProposal(auth.actor(), ws, proposal,
        new AiService.AcceptBody(UUID.fromString(sheetId), UUID.fromString(columnId), title, description, assignees, dueGiven, due));
  }

  @PostMapping("/task-proposals/{proposalId}/dismiss")
  public ResponseEntity<Void> dismiss(Auth auth, @PathVariable String workspaceId, @PathVariable String proposalId) {
    Check c = new Check();
    UUID ws = c.uuidParam("workspaceId", workspaceId);
    UUID proposal = c.uuidParam("proposalId", proposalId);
    c.done();
    ai.dismissProposal(auth.actor(), ws, proposal);
    return ResponseEntity.noContent().build();
  }
}
