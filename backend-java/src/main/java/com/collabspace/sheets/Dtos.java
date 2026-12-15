package com.collabspace.sheets;

import java.util.List;
import java.util.UUID;

import com.collabspace.sheets.content.ContentDiff;
import com.fasterxml.jackson.databind.JsonNode;

/** Response shapes, field for field the Zod DTOs in packages/shared/src/api.js. */
public final class Dtos {
  private Dtos() {}

  public record SheetDto(UUID id, UUID workspaceId, String type, String title, int position, String status, UUID createdBy,
                         UUID lastEditedBy, UUID currentVersionId, String createdAt, String updatedAt, String archivedAt) {}

  public record RevisionDto(UUID id, int number, String reason, String label, UUID createdBy, String createdByName, String createdAt,
                            int schemaVersion, String checksum, int byteSize, int contentVersion, UUID restoredFromRevisionId) {}

  public record RevisionDetailDto(UUID id, int number, String reason, String label, UUID createdBy, String createdByName,
                                  String createdAt, int schemaVersion, String checksum, int byteSize, int contentVersion,
                                  UUID restoredFromRevisionId, JsonNode content) {
    static RevisionDetailDto of(RevisionDto r, JsonNode content) {
      return new RevisionDetailDto(r.id(), r.number(), r.reason(), r.label(), r.createdBy(), r.createdByName(), r.createdAt(),
          r.schemaVersion(), r.checksum(), r.byteSize(), r.contentVersion(), r.restoredFromRevisionId(), content);
    }
  }

  public record SheetContentDto(UUID sheetId, String type, int version, int schemaVersion, int storedSchemaVersion, JsonNode content,
                                String checksum, int byteSize, UUID updatedBy, String updatedAt, RevisionDto latestRevision,
                                boolean headInHistory) {}

  public record SaveSheetContentResponse(UUID sheetId, String type, int version, int schemaVersion, int storedSchemaVersion,
                                         JsonNode content, String checksum, int byteSize, UUID updatedBy, String updatedAt,
                                         RevisionDto latestRevision, boolean headInHistory, boolean unchanged,
                                         List<RevisionDto> revisionsCreated) {
    static SaveSheetContentResponse of(SheetContentDto c, boolean unchanged, List<RevisionDto> created) {
      return new SaveSheetContentResponse(c.sheetId(), c.type(), c.version(), c.schemaVersion(), c.storedSchemaVersion(), c.content(),
          c.checksum(), c.byteSize(), c.updatedBy(), c.updatedAt(), c.latestRevision(), c.headInHistory(), unchanged, List.copyOf(created));
    }
  }

  public record ComparisonFrom(UUID revisionId, int number, String checksum, int byteSize) {}

  public record ComparisonTo(UUID revisionId, Integer number, String label, String checksum, int byteSize) {}

  public record RevisionComparisonDto(ComparisonFrom from, ComparisonTo to, boolean identical, boolean checksumEqual, int byteSizeDelta,
                                      List<ContentDiff.CollectionDiff> collections, List<String> fieldsChanged) {}

  public record LinkedSheetDto(UUID id, String title, String type, String status) {}

  public record SheetLinksDto(List<LinkedSheetDto> outgoing, List<LinkedSheetDto> backlinks) {}
}
