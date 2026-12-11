package com.collabspace.sheets.content;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;

import com.fasterxml.jackson.databind.JsonNode;

/** Comparison metadata between two versions of one sheet, keyed by stable item IDs (port of diffContent). */
public final class ContentDiff {
  private ContentDiff() {}

  private static final Map<SheetType, List<String>> COLLECTIONS = Map.of(
      SheetType.RICH_TEXT, List.of("blocks"),
      SheetType.TABLE, List.of("columns", "rows"),
      SheetType.TASK_BOARD, List.of("columns", "labels", "tasks"),
      SheetType.DIAGRAM, List.of("nodes", "edges"),
      SheetType.NOTE, List.of());

  public record CollectionDiff(String name, List<String> added, List<String> removed, List<String> changed, boolean reordered) {}

  public record Result(boolean identical, List<CollectionDiff> collections, List<String> fieldsChanged) {}

  /** Jackson's ObjectNode equality ignores key order, like comparing canonical (sorted-key) JSON. */
  public static Result diff(SheetType type, JsonNode a, JsonNode b) {
    List<CollectionDiff> collections = new ArrayList<>();
    for (String name : COLLECTIONS.get(type)) {
      Map<String, JsonNode> beforeById = new HashMap<>();
      List<String> beforeOrder = new ArrayList<>();
      for (JsonNode x : a.path(name)) {
        beforeById.put(x.path("id").asText(), x);
        beforeOrder.add(x.path("id").asText());
      }
      Set<String> afterIds = new java.util.HashSet<>();
      List<String> afterOrder = new ArrayList<>();
      for (JsonNode x : b.path(name)) {
        afterIds.add(x.path("id").asText());
        afterOrder.add(x.path("id").asText());
      }
      List<String> added = new ArrayList<>();
      List<String> changed = new ArrayList<>();
      for (JsonNode x : b.path(name)) {
        String id = x.path("id").asText();
        if (!beforeById.containsKey(id)) added.add(id);
        else if (!beforeById.get(id).equals(x)) changed.add(id);
      }
      List<String> removed = beforeOrder.stream().filter(id -> !afterIds.contains(id)).toList();
      List<String> keptBefore = beforeOrder.stream().filter(afterIds::contains).toList();
      List<String> keptAfter = afterOrder.stream().filter(beforeById::containsKey).toList();
      boolean reordered = false;
      for (int i = 0; i < keptBefore.size(); i++) {
        if (i >= keptAfter.size() || !keptBefore.get(i).equals(keptAfter.get(i))) {
          reordered = true;
          break;
        }
      }
      collections.add(new CollectionDiff(name, added, removed, changed, reordered));
    }
    Set<String> fields = new TreeSet<>();
    a.fieldNames().forEachRemaining(fields::add);
    b.fieldNames().forEachRemaining(fields::add);
    fields.removeAll(COLLECTIONS.get(type));
    List<String> fieldsChanged = fields.stream().filter(k -> !java.util.Objects.equals(a.get(k), b.get(k))).toList();
    boolean identical = fieldsChanged.isEmpty()
        && collections.stream().allMatch(c -> c.added().isEmpty() && c.removed().isEmpty() && c.changed().isEmpty() && !c.reordered());
    return new Result(identical, collections, fieldsChanged);
  }
}
