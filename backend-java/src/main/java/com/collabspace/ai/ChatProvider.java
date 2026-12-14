package com.collabspace.ai;

import java.util.List;

/**
 * Chat ("generation") providers (port of apps/api/src/modules/ai/chat.ts). A provider receives ONLY:
 * the task, the user's question, the authorized evidence (already filtered by permission) and, for
 * task proposals, the member list (id + display name). It never receives configuration,
 * credentials, other workspaces or tools, and its output is data that the service validates; it
 * cannot cause any write.
 */
public interface ChatProvider {
  /** Stable id shown in responses, e.g. "fake-extractive-v1" or "anthropic:claude-opus-5-5". */
  String id();

  /** "fake" or "real". Only real calls count against the daily budget. */
  String kind();

  /** Returns the raw JSON text of the model's answer. The caller parses and validates it. */
  String generate(GenerateRequest req, Signal signal) throws Exception;

  enum Task {
    ANSWER("answer"), TOPICS("topics"), DECISIONS("decisions"), TASKS("tasks");

    public final String wire;

    Task(String wire) {
      this.wire = wire;
    }
  }

  record Evidence(String ref, String sheetTitle, String sourceType, String label, String text, String updatedAt) {}

  record Member(String id, String name) {}

  record GenerateRequest(Task task, String question, List<Evidence> evidence, List<Member> members, String today) {}

  /** Cancellation seen by a provider: true once the caller cancelled or the time limit passed. */
  interface Signal {
    boolean aborted();

    Signal NEVER = () -> false;
  }
}
