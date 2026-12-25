package com.collabspace;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.List;
import java.util.UUID;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;

import com.collabspace.ai.AiIndexer;
import com.collabspace.collab.Protocol;
import com.collabspace.notification.OutboxWorker;
import com.collabspace.support.AiFixtures;
import com.collabspace.support.Api;
import com.collabspace.support.CollabClient;
import com.fasterxml.jackson.databind.JsonNode;

/** Phase 6: account deletion and workspace export, as documented in docs/data-lifecycle.md. */
class LifecycleTest extends AiFixtures {
  private static final String PASSWORD = "correct horse battery";
  private static final String DELETE = "/api/v1/auth/delete-account";

  @Autowired
  AiIndexer indexer;
  @Autowired
  OutboxWorker outbox;

  private static Api.Res delete(Api who) {
    return who.post(DELETE, Api.json("password", PASSWORD));
  }

  private int count(String sql, Object... args) {
    return db.queryForObject(sql, Integer.class, args);
  }

  private String comment(Api who, String ws, String sheet, String body) {
    Api.Res r = who.post(threadsUrl(ws, sheet), Api.json("anchor", obj("kind", "sheet"), "body", body, "clientRequestId", UUID.randomUUID().toString()));
    assertThat(r.status()).as(r.toString()).isEqualTo(201);
    return r.body().get("id").asText();
  }

  /** Every place in the database that still contains the text, searched over all text of all tables. */
  private List<String> tablesContaining(String text) {
    return db.queryForList("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'", String.class)
        .stream().filter(t -> count("SELECT count(*)::int FROM \"" + t + "\" x WHERE strpos(lower(x::text), lower(?)) > 0", text) > 0).toList();
  }

  @Test
  void deletionErasesThePersonAndKeepsTheTeamsWork() throws Exception {
    String name = "Zelda" + UUID.randomUUID().toString().substring(0, 8);
    Api owner = signup("life-owner");
    Api leaver = signup(name);
    String ws = createWorkspace(owner, "Shared");
    addMember(owner, ws, leaver, "EDITOR");
    String sheet = newSheet(leaver, ws, "NOTE", "Team note");
    assertThat(save(leaver, ws, sheet, obj("schemaVersion", 2, "text", "Text the team keeps", "links", List.of())).status()).isEqualTo(200);
    String secret = "walrus" + UUID.randomUUID().toString().substring(0, 8);
    String thread = comment(leaver, ws, sheet, "My " + secret + " comment for <@" + owner.userId + ">");
    comment(owner, ws, sheet, "Thanks <@" + leaver.userId + ">");
    assertThat(owner.post("/api/v1/workspaces/" + ws + "/invitations", Api.json("email", uniqueEmail("x"), "role", "VIEWER")).status()).isEqualTo(201);
    String privateWs = createWorkspace(leaver, "Only mine");
    String privateSheet = newSheet(leaver, privateWs, "NOTE", "Diary");
    // A workspace the person left before: their comments there must go too.
    String oldWs = createWorkspace(owner, "Old team");
    addMember(owner, oldWs, leaver, "COMMENTER");
    String oldSheet = newSheet(owner, oldWs, "NOTE", "Old note");
    comment(leaver, oldWs, oldSheet, "Old " + secret);
    assertThat(leaver.delete("/api/v1/workspaces/" + oldWs + "/members/" + leaver.userId).status()).isEqualTo(204);
    outbox.drain();
    indexer.runOnce(UUID.fromString(ws));
    indexer.runOnce(UUID.fromString(oldWs));
    // The copies exist before, otherwise the checks below would prove nothing.
    assertThat(tablesContaining(secret)).contains("comments", "ai_chunks", "notifications");
    assertThat(tablesContaining(leaver.email)).contains("users");
    String oldAccess = leaver.cookies.get("csa_access");
    String oldRefresh = leaver.cookies.get("csa_refresh");
    CollabClient socket = new CollabClient(port, ws).open(leaver, sheet, null);
    socket.awaitSynced();

    Api.Res res = delete(leaver);
    assertThat(res.status()).as(res.toString()).isEqualTo(204);

    // Sessions: the open socket closes, the old cookies and the password stop working.
    assertThat(socket.awaitClose()).isEqualTo(Protocol.UNAUTHENTICATED);
    assertThat(leaver.cookies).isEmpty();
    leaver.cookies.put("csa_access", oldAccess);
    leaver.cookies.put("csa_refresh", oldRefresh);
    assertThat(leaver.get("/api/v1/auth/me").status()).isEqualTo(401);
    assertThat(leaver.post("/api/v1/auth/refresh").status()).isEqualTo(401);
    assertThat(anon().post("/api/v1/auth/login", Api.json("email", leaver.email, "password", PASSWORD)).code()).isEqualTo("INVALID_CREDENTIALS");
    assertThat(count("SELECT count(*)::int FROM sessions WHERE user_id = ?::uuid", leaver.userId)).isZero();

    // Personal data: name, email and comment text are in no table, also after the search index is rebuilt.
    indexer.runOnce(UUID.fromString(ws));
    indexer.runOnce(UUID.fromString(oldWs));
    assertThat(tablesContaining(secret)).isEmpty();
    assertThat(tablesContaining(name)).isEmpty();
    assertThat(tablesContaining(leaver.email)).isEmpty();
    assertThat(count("SELECT count(*)::int FROM audit_events WHERE actor_user_id = ?::uuid AND ip IS NOT NULL", leaver.userId)).isZero();

    // The private workspace is gone with its content; the team keeps the note and its history.
    assertThat(count("SELECT count(*)::int FROM workspaces WHERE id = ?::uuid", privateWs)).isZero();
    assertThat(count("SELECT count(*)::int FROM sheet_versions WHERE sheet_id = ?::uuid", privateSheet)).isZero();
    assertThat(owner.get(contentUrl(ws, sheet)).body().at("/content/text").asText()).isEqualTo("Text the team keeps");
    assertThat(owner.get("/api/v1/workspaces/" + ws + "/sheets/" + sheet + "/revisions").body().at("/items/0/createdByName").asText())
        .isEqualTo("Deleted user");
    assertThat(owner.get(threadsUrl(ws, sheet) + "/" + thread).toString()).contains("Deleted user").doesNotContain(secret);
    assertThat(owner.get("/api/v1/workspaces/" + ws + "/members").body().get("items")).hasSize(1);

    // The address is free again and gets a new, empty account.
    Api.Res again = anon().post("/api/v1/auth/signup", Api.json("email", leaver.email, "password", PASSWORD, "displayName", "New"));
    assertThat(again.status()).isEqualTo(201);
    assertThat(again.body().at("/user/id").asText()).isNotEqualTo(leaver.userId);
  }

  @Test
  void deletionNeedsThePasswordAndLeavesNoSharedWorkspaceWithoutAnOwner() {
    Api owner = signup("sole-owner");
    Api member = signup("member");
    String ws = createWorkspace(owner, "Needs an owner");
    addMember(owner, ws, member, "EDITOR");

    assertThat(anon().post(DELETE, Api.json("password", PASSWORD)).status()).isEqualTo(401);
    assertThat(owner.post(DELETE, Api.json("password", "wrong password")).code()).isEqualTo("WRONG_PASSWORD");
    assertThat(owner.post(DELETE, Api.json()).status()).isEqualTo(400);
    Api.Res blocked = delete(owner);
    assertThat(blocked.code()).isEqualTo("OWNS_SHARED_WORKSPACES");
    assertThat(blocked.body().at("/error/details/workspaces/0/id").asText()).isEqualTo(ws);
    // Nothing changed.
    assertThat(owner.get("/api/v1/workspaces/" + ws).status()).isEqualTo(200);

    assertThat(owner.post("/api/v1/workspaces/" + ws + "/transfer-ownership", Api.json("userId", member.userId)).status()).isEqualTo(200);
    assertThat(delete(owner).status()).isEqualTo(204);
    assertThat(member.get("/api/v1/workspaces/" + ws).body().get("role").asText()).isEqualTo("OWNER");
    // The deleted person cannot be added again by the old address.
    assertThat(member.post("/api/v1/workspaces/" + ws + "/members", Api.json("email", owner.email, "role", "VIEWER")).status()).isEqualTo(404);
  }

  @Test
  void wrongPasswordsAreRateLimited() {
    Api who = signup("guesser");
    Api.Res last = null;
    for (int i = 0; i < 50 && (last == null || last.status() != 429); i++) last = who.post(DELETE, Api.json("password", "guess " + i));
    assertThat(last.status()).isEqualTo(429);
    assertThat(who.get("/api/v1/auth/me").status()).isEqualTo(200);
  }

  @Test
  void exportHoldsTheWorkspaceAndNothingElse() {
    Team t = seedAiWorkspace("export");
    Api.Res r = t.admin().get("/api/v1/workspaces/" + t.ws() + "/export");
    assertThat(r.status()).isEqualTo(200);
    assertThat(r.headers().firstValue("content-disposition").orElse("")).contains("attachment");
    assertThat(r.headers().firstValue("cache-control")).hasValue("no-store");
    JsonNode e = r.body();
    assertThat(e.get("complete").asBoolean()).isTrue();
    assertThat(e.at("/workspace/id").asText()).isEqualTo(t.ws());
    assertThat(e.get("members")).hasSize(5);
    assertThat(e.get("sheets")).hasSize(5);
    for (JsonNode s : e.get("sheets")) {
      String id = s.at("/sheet/id").asText();
      assertThat(s.get("content")).isEqualTo(t.owner().get(contentUrl(t.ws(), id)).body().get("content"));
      assertThat(s.get("revisions").size()).isPositive();
    }
    assertThat(e.toString()).contains("Is 40000 euros enough").doesNotContain("zebra", "argon2", "token", "\"ip\"");
    assertThat(count("SELECT count(*)::int FROM audit_events WHERE workspace_id = ?::uuid AND action = 'workspace.exported'", t.ws())).isEqualTo(1);
  }

  @Test
  void onlyManagersExportAndOutsidersGet404() {
    Team t = seedAiWorkspace("export-roles");
    String path = "/api/v1/workspaces/" + t.ws() + "/export";
    assertThat(t.owner().get(path).status()).isEqualTo(200);
    for (Api who : List.of(t.editor(), t.commenter(), t.viewer())) assertThat(who.get(path).status()).isEqualTo(403);
    assertThat(t.outsider().get(path).status()).isEqualTo(404);
    assertThat(t.outsider().get("/api/v1/workspaces/" + UUID.randomUUID() + "/export").status()).isEqualTo(404);
    assertThat(anon().get(path).status()).isEqualTo(401);
  }
}
