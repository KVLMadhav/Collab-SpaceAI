package com.collabspace;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.UUID;

import org.junit.jupiter.api.Test;

import com.collabspace.support.Api;
import com.collabspace.support.IntegrationTest;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;

class AuthorizationTest extends IntegrationTest {

  private static JsonNode withoutRequestId(Api.Res r) {
    return ((ObjectNode) r.body().get("error").deepCopy()).without("requestId");
  }

  @Test
  void outsidersGetTheSame404ForRealAndGuessedIds() {
    Api owner = signup("owner");
    String ws = createWorkspace(owner, "Secret plans");
    String sheet = createSheet(owner, ws, "NOTE", "Launch").get("id").asText();
    Api outsider = signup("outsider");
    String guessed = UUID.randomUUID().toString();

    for (String path : new String[] {"", "/members", "/sheets", "/sheets/" + sheet, "/sheets/" + sheet + "/content",
        "/sheets/" + sheet + "/revisions", "/audit-events"}) {
      Api.Res real = outsider.get("/api/v1/workspaces/" + ws + path);
      Api.Res fake = outsider.get("/api/v1/workspaces/" + guessed + path.replace(sheet, UUID.randomUUID().toString()));
      assertThat(real.status()).as(path).isEqualTo(404);
      assertThat(fake.status()).as(path).isEqualTo(404);
      assertThat(withoutRequestId(real)).as(path).isEqualTo(withoutRequestId(fake));
      assertThat(real.body().at("/error/message").asText()).isEqualTo("Workspace not found");
    }
    // Writes too: an outsider cannot even learn the workspace exists by trying to change it.
    assertThat(outsider.patch("/api/v1/workspaces/" + ws, Api.json("name", "Mine")).status()).isEqualTo(404);
    assertThat(outsider.post("/api/v1/workspaces/" + ws + "/sheets", Api.json("type", "NOTE", "title", "x")).status()).isEqualTo(404);
  }

  @Test
  void aSheetIdFromAnotherWorkspaceIsNotFoundThroughYourOwnWorkspace() {
    Api a = signup("a");
    Api b = signup("b");
    String wsA = createWorkspace(a, "A");
    String wsB = createWorkspace(b, "B");
    String sheetB = createSheet(b, wsB, "TABLE", "B's table").get("id").asText();
    Api.Res r = a.get("/api/v1/workspaces/" + wsA + "/sheets/" + sheetB);
    assertThat(r.status()).isEqualTo(404);
    assertThat(r.body().at("/error/message").asText()).isEqualTo("Sheet not found");
    assertThat(a.post("/api/v1/workspaces/" + wsA + "/sheets/" + sheetB + "/archive").status()).isEqualTo(404);
  }

  @Test
  void roleMatrixIsEnforcedByTheBackend() {
    Api owner = signup("owner");
    String ws = createWorkspace(owner, "Team");
    Api admin = signup("admin");
    Api editor = signup("editor");
    Api commenter = signup("commenter");
    Api viewer = signup("viewer");
    addMember(owner, ws, admin, "ADMIN");
    addMember(owner, ws, editor, "EDITOR");
    addMember(owner, ws, commenter, "COMMENTER");
    addMember(owner, ws, viewer, "VIEWER");
    String sheets = "/api/v1/workspaces/" + ws + "/sheets";

    // Everyone reads.
    for (Api u : new Api[] {admin, editor, commenter, viewer}) {
      assertThat(u.get(sheets).status()).isEqualTo(200);
      assertThat(u.get("/api/v1/workspaces/" + ws + "/members").status()).isEqualTo(200);
    }
    // Only EDITOR and above create and edit.
    assertThat(viewer.post(sheets, Api.json("type", "NOTE", "title", "v")).code()).isEqualTo("FORBIDDEN");
    assertThat(commenter.post(sheets, Api.json("type", "NOTE", "title", "c")).status()).isEqualTo(403);
    String id = editor.post(sheets, Api.json("type", "NOTE", "title", "e")).body().get("id").asText();
    assertThat(viewer.put(sheets + "/" + id + "/content", Api.json("baseVersion", 1, "content", Api.json())).status()).isEqualTo(403);

    // EDITOR archives but cannot permanently delete; ADMIN can.
    assertThat(editor.post(sheets + "/" + id + "/archive").status()).isEqualTo(200);
    assertThat(editor.delete(sheets + "/" + id).status()).isEqualTo(403);
    assertThat(admin.delete(sheets + "/" + id).status()).isEqualTo(204);

    // Workspace settings, members and the audit log are OWNER/ADMIN only.
    assertThat(editor.patch("/api/v1/workspaces/" + ws, Api.json("name", "x")).status()).isEqualTo(403);
    assertThat(admin.patch("/api/v1/workspaces/" + ws, Api.json("name", "Renamed")).status()).isEqualTo(200);
    assertThat(viewer.get("/api/v1/workspaces/" + ws + "/audit-events").status()).isEqualTo(403);
    assertThat(admin.get("/api/v1/workspaces/" + ws + "/audit-events").status()).isEqualTo(200);
    assertThat(editor.post("/api/v1/workspaces/" + ws + "/members", Api.json("email", signup("x").email, "role", "VIEWER")).status())
        .isEqualTo(403);
  }

  @Test
  void adminsCannotEscalateAndTheLastOwnerStays() {
    Api owner = signup("owner");
    String ws = createWorkspace(owner, "Team");
    Api admin = signup("admin");
    Api admin2 = signup("admin2");
    Api editor = signup("editor");
    addMember(owner, ws, admin, "ADMIN");
    addMember(owner, ws, admin2, "ADMIN");
    addMember(owner, ws, editor, "EDITOR");
    String members = "/api/v1/workspaces/" + ws + "/members/";

    assertThat(admin.patch(members + editor.userId, Api.json("role", "OWNER")).body().at("/error/message").asText())
        .isEqualTo("Only an owner can grant the owner role");
    assertThat(admin.patch(members + owner.userId, Api.json("role", "VIEWER")).status()).isEqualTo(403);
    assertThat(admin.patch(members + admin2.userId, Api.json("role", "VIEWER")).body().at("/error/message").asText())
        .isEqualTo("Only an owner can change or remove an admin");
    assertThat(admin.patch(members + editor.userId, Api.json("role", "COMMENTER")).status()).isEqualTo(200);

    Api.Res demoteSelf = owner.patch(members + owner.userId, Api.json("role", "ADMIN"));
    assertThat(demoteSelf.status()).isEqualTo(409);
    assertThat(demoteSelf.code()).isEqualTo("LAST_OWNER");
    assertThat(owner.delete(members + owner.userId).code()).isEqualTo("LAST_OWNER");
  }

  @Test
  void removalAndRoleChangesApplyOnTheVeryNextRequest() {
    Api owner = signup("owner");
    String ws = createWorkspace(owner, "Team");
    Api member = signup("member");
    addMember(owner, ws, member, "EDITOR");
    String sheets = "/api/v1/workspaces/" + ws + "/sheets";
    assertThat(member.post(sheets, Api.json("type", "NOTE", "title", "ok")).status()).isEqualTo(201);

    owner.patch("/api/v1/workspaces/" + ws + "/members/" + member.userId, Api.json("role", "VIEWER"));
    assertThat(member.post(sheets, Api.json("type", "NOTE", "title", "no")).status()).isEqualTo(403);

    assertThat(owner.delete("/api/v1/workspaces/" + ws + "/members/" + member.userId).status()).isEqualTo(204);
    assertThat(member.get(sheets).status()).isEqualTo(404);

    // A member can always leave by themselves.
    Api leaver = signup("leaver");
    addMember(owner, ws, leaver, "VIEWER");
    assertThat(leaver.delete("/api/v1/workspaces/" + ws + "/members/" + leaver.userId).status()).isEqualTo(204);
    assertThat(db.queryForObject("SELECT count(*)::int FROM audit_events WHERE action = 'member.left' AND workspace_id = ?::uuid",
        Integer.class, ws)).isEqualTo(1);
  }

  @Test
  void unauthenticatedRequestsGet401AndMalformedIdsGet400() {
    Api anon = anon();
    String ws = UUID.randomUUID().toString();
    assertThat(anon.get("/api/v1/workspaces").code()).isEqualTo("UNAUTHENTICATED");
    assertThat(anon.get("/api/v1/workspaces/" + ws + "/sheets").status()).isEqualTo(401);
    // Validation runs before authentication, as in the Fastify lifecycle.
    Api.Res bad = anon.get("/api/v1/workspaces/not-a-uuid");
    assertThat(bad.status()).isEqualTo(400);
    assertThat(bad.body().at("/error/details/0/path").asText()).isEqualTo("params/workspaceId");
  }

  @Test
  void theRequestBodyCannotChooseTheUser() {
    Api owner = signup("owner");
    Api other = signup("other");
    ObjectNode body = Api.json("name", "Mine", "userId", other.userId, "created_by", other.userId, "role", "VIEWER");
    Api.Res r = owner.post("/api/v1/workspaces", body);
    assertThat(r.status()).isEqualTo(201);
    assertThat(r.body().get("role").asText()).isEqualTo("OWNER");
    assertThat(db.queryForObject("SELECT created_by::text FROM workspaces WHERE id = ?::uuid", String.class, r.body().get("id").asText()))
        .isEqualTo(owner.userId);
  }
}
