package com.collabspace;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.ArrayList;
import java.util.List;

import org.junit.jupiter.api.Test;

import com.collabspace.support.Api;
import com.collabspace.support.IntegrationTest;
import com.fasterxml.jackson.databind.JsonNode;

class WorkspaceTest extends IntegrationTest {

  @Test
  void createReadRenameAndAuditWithoutSecrets() {
    Api owner = signup("owner");
    Api.Res created = owner.post("/api/v1/workspaces", Api.json("name", "  Roadmap  "));
    assertThat(created.status()).isEqualTo(201);
    JsonNode ws = created.body();
    assertThat(ws.get("name").asText()).isEqualTo("Roadmap");
    assertThat(ws.get("role").asText()).isEqualTo("OWNER");
    assertThat(ws.get("memberCount").asInt()).isEqualTo(1);
    assertThat(ws.get("createdAt").asText()).matches("\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z");
    String id = ws.get("id").asText();

    assertThat(owner.patch("/api/v1/workspaces/" + id, Api.json("name", "Roadmap 2027")).body().get("name").asText())
        .isEqualTo("Roadmap 2027");
    JsonNode audit = owner.get("/api/v1/workspaces/" + id + "/audit-events").body();
    assertThat(audit.get("items").findValuesAsText("action")).containsExactly("workspace.updated", "workspace.created");
    assertThat(audit.toString()).doesNotContain("password").doesNotContain("token");
  }

  @Test
  void listIsPaginatedWithAnOpaqueCursor() {
    Api owner = signup("pager");
    for (int i = 0; i < 5; i++) createWorkspace(owner, "W" + i);
    List<String> names = new ArrayList<>();
    String cursor = null;
    int pages = 0;
    do {
      Api.Res r = owner.get("/api/v1/workspaces?limit=2" + (cursor == null ? "" : "&cursor=" + cursor));
      assertThat(r.status()).isEqualTo(200);
      r.body().get("items").forEach(w -> names.add(w.get("name").asText()));
      cursor = r.body().get("nextCursor").isNull() ? null : r.body().get("nextCursor").asText();
      pages++;
    } while (cursor != null);
    assertThat(names).containsExactly("W0", "W1", "W2", "W3", "W4");
    assertThat(pages).isEqualTo(3);

    assertThat(owner.get("/api/v1/workspaces?cursor=garbage!").code()).isEqualTo("INVALID_CURSOR");
    assertThat(owner.get("/api/v1/workspaces?limit=101").code()).isEqualTo("VALIDATION_ERROR");
  }

  @Test
  void membersAreAddedByEmailAndListed() {
    Api owner = signup("owner");
    String ws = createWorkspace(owner, "Team");
    Api friend = signup("friend");
    Api.Res added = owner.post("/api/v1/workspaces/" + ws + "/members", Api.json("email", friend.email.toUpperCase(), "role", "EDITOR"));
    assertThat(added.status()).isEqualTo(201);
    assertThat(added.body().get("userId").asText()).isEqualTo(friend.userId);
    assertThat(owner.post("/api/v1/workspaces/" + ws + "/members", Api.json("email", friend.email, "role", "VIEWER")).code())
        .isEqualTo("ALREADY_MEMBER");
    assertThat(owner.post("/api/v1/workspaces/" + ws + "/members", Api.json("email", uniqueEmail("nobody"), "role", "VIEWER")).status())
        .isEqualTo(404);
    JsonNode items = owner.get("/api/v1/workspaces/" + ws + "/members").body().get("items");
    assertThat(items.findValuesAsText("role")).containsExactly("OWNER", "EDITOR");
    assertThat(friend.get("/api/v1/workspaces/" + ws).body().get("memberCount").asInt()).isEqualTo(2);
  }
}
