package com.collabspace.sheets;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.List;
import java.util.UUID;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

import com.collabspace.common.ApiException;
import com.collabspace.common.Times;
import com.collabspace.sheets.content.SheetType;

/** Port of sheets/rows.ts. Every lookup is scoped by workspace: a sheet ID from another workspace is "not found". */
@Component
public class SheetRows {
  static final String COLUMNS = """
      id, workspace_id, type::text AS type, title, position, status::text AS status, created_by, last_edited_by,
      current_version_id, created_at, updated_at, archived_at""";

  private final JdbcTemplate db;

  public SheetRows(JdbcTemplate db) {
    this.db = db;
  }

  public record SheetRow(Dtos.SheetDto dto) {
    public UUID id() { return dto.id(); }
    public SheetType type() { return SheetType.valueOf(dto.type()); }
    public String title() { return dto.title(); }
    public int position() { return dto.position(); }
    public boolean archived() { return "ARCHIVED".equals(dto.status()); }
  }

  static Dtos.SheetDto map(ResultSet rs, int i) throws SQLException {
    return new Dtos.SheetDto(rs.getObject("id", UUID.class), rs.getObject("workspace_id", UUID.class), rs.getString("type"),
        rs.getString("title"), rs.getInt("position"), rs.getString("status"), rs.getObject("created_by", UUID.class),
        rs.getObject("last_edited_by", UUID.class), rs.getObject("current_version_id", UUID.class), Times.iso(rs, "created_at"),
        Times.iso(rs, "updated_at"), Times.iso(rs, "archived_at"));
  }

  public SheetRow load(UUID workspaceId, UUID sheetId, boolean lock) {
    List<Dtos.SheetDto> rows = db.query(
        "SELECT " + COLUMNS + " FROM sheets WHERE workspace_id = ? AND id = ?" + (lock ? " FOR UPDATE" : ""), SheetRows::map,
        workspaceId, sheetId);
    if (rows.isEmpty()) throw ApiException.notFound("Sheet");
    return new SheetRow(rows.get(0));
  }
}
