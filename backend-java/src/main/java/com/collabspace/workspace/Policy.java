package com.collabspace.workspace;

import java.util.List;
import java.util.UUID;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

import com.collabspace.common.ApiException;

/**
 * The single authorization entry point for anything inside a workspace (port of policy.ts).
 *
 * - Not a member, or the workspace does not exist: 404 with the same message, so a guessed
 *   workspace ID reveals nothing.
 * - Member without the permission: 403 (they already know the workspace exists).
 *
 * The role is read from the database on every call (inside the caller's transaction when there
 * is one), so a role change or removal applies to the very next request.
 */
@Component
public class Policy {
  private final JdbcTemplate db;

  public Policy(JdbcTemplate db) {
    this.db = db;
  }

  public Role authorize(UUID userId, UUID workspaceId, Role.Action action) {
    List<String> rows = db.queryForList(
        "SELECT role::text FROM workspace_members WHERE workspace_id = ? AND user_id = ?", String.class, workspaceId, userId);
    if (rows.isEmpty()) throw ApiException.notFound("Workspace");
    Role role = Role.valueOf(rows.get(0));
    if (!role.can(action)) throw ApiException.forbidden();
    return role;
  }
}
