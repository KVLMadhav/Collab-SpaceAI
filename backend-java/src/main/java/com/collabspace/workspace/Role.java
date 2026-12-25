package com.collabspace.workspace;

import java.util.EnumSet;
import java.util.Set;

/** Same permission table as packages/shared/src/roles.js. */
public enum Role {
  OWNER(5), ADMIN(4), EDITOR(3), COMMENTER(2), VIEWER(1);

  public final int rank;

  Role(int rank) {
    this.rank = rank;
  }

  private static final Set<Action> READ = EnumSet.of(Action.WORKSPACE_READ, Action.MEMBERS_READ, Action.SHEET_READ);
  private static final Set<Action> COMMENT = with(READ, Action.SHEET_COMMENT);
  private static final Set<Action> EDIT = with(COMMENT, Action.SHEET_CREATE, Action.SHEET_UPDATE, Action.SHEET_ARCHIVE);
  // An export holds every member's email and all content, and deleting a sheet removes its history: both are limited to workspace managers.
  private static final Set<Action> MANAGE =
      with(EDIT, Action.WORKSPACE_UPDATE, Action.MEMBERS_MANAGE, Action.AUDIT_READ, Action.SHEET_DELETE, Action.WORKSPACE_EXPORT);

  private static Set<Action> with(Set<Action> base, Action... more) {
    EnumSet<Action> s = EnumSet.copyOf(base);
    s.addAll(Set.of(more));
    return s;
  }

  public boolean can(Action action) {
    return switch (this) {
      case OWNER, ADMIN -> MANAGE.contains(action);
      case EDITOR -> EDIT.contains(action);
      case COMMENTER -> COMMENT.contains(action);
      case VIEWER -> READ.contains(action);
    };
  }

  public enum Action {
    WORKSPACE_READ, WORKSPACE_UPDATE, WORKSPACE_EXPORT, MEMBERS_READ, MEMBERS_MANAGE, AUDIT_READ,
    SHEET_READ, SHEET_CREATE, SHEET_UPDATE, SHEET_ARCHIVE, SHEET_COMMENT, SHEET_DELETE
  }

  public static final Set<String> NAMES = Set.of("OWNER", "ADMIN", "EDITOR", "COMMENTER", "VIEWER");
}
