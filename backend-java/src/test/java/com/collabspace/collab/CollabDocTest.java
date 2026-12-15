package com.collabspace.collab;

import static org.assertj.core.api.Assertions.assertThat;

import com.collabspace.collab.yjs.YDoc;
import com.collabspace.sheets.content.ContentSchemas;
import com.collabspace.sheets.content.SheetType;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.stream.Stream;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.MethodSource;

/**
 * Replays scenarios recorded from the browser's collaboration document code
 * (packages/shared/src/collab/doc.js with the real yjs library, see src/test/node/collab-doc-fixtures.mjs).
 * Same client ids, same edits: the Java server must produce byte-identical updates and the same materialized content on every replica.
 */
class CollabDocTest {
  private static final ObjectMapper MAPPER = new ObjectMapper();

  static Stream<JsonNode> scenarios() throws Exception {
    try (InputStream in = CollabDocTest.class.getResourceAsStream("/yjs/collab-doc-fixtures.json")) {
      List<JsonNode> out = new ArrayList<>();
      MAPPER.readTree(in).get("scenarios").forEach(out::add);
      return out.stream();
    }
  }

  private static final class Replica {
    final YDoc doc;
    final List<byte[]> outbox = new ArrayList<>();
    byte[] last;

    Replica(long clientId) {
      doc = new YDoc(clientId);
      doc.onUpdate((u, origin) -> {
        if (!"remote".equals(origin)) {
          outbox.add(u);
          last = u;
        }
      });
    }
  }

  @ParameterizedTest(name = "{index}")
  @MethodSource("scenarios")
  void matchesTheBrowserDocumentCode(JsonNode s) {
    String name = s.get("name").asText();
    SheetType type = SheetType.valueOf(s.get("type").asText());
    JsonNode seed = s.get("seed");

    YDoc seedDoc = new YDoc(1);
    seedDoc.transactVoid(tr -> CollabDoc.reconcile(tr, seedDoc, type, seed, null), "load");
    byte[] seedUpdate = seedDoc.encodeStateAsUpdate();
    assertThat(Base64.getEncoder().encodeToString(seedUpdate)).as(name + " seed update").isEqualTo(s.get("seedUpdate").asText());
    assertThat(CollabDoc.canonical(CollabDoc.materialize(seedDoc, type, CollabDoc.Mode.STORAGE))).as(name + " seed round trip").isEqualTo(CollabDoc.canonical(seed));

    List<Replica> reps = new ArrayList<>();
    for (int i = 0; i < s.get("replicas").asInt(); i++) {
      Replica r = new Replica(1000 + i);
      r.doc.applyUpdate(seedUpdate, "remote");
      reps.add(r);
    }
    int stepNo = 0;
    for (JsonNode step : s.get("steps")) {
      stepNo++;
      switch (step.get("op").asText()) {
        case "edit" -> {
          Replica r = reps.get(step.get("r").asInt());
          JsonNode base = step.get("base").isNull() ? null : step.get("base");
          if (base != null) {
            assertThat(CollabDoc.canonical(CollabDoc.materialize(r.doc, type, CollabDoc.Mode.DISPLAY))).as(name + " step " + stepNo + " view before edit").isEqualTo(CollabDoc.canonical(base));
          }
          int before = r.outbox.size();
          r.doc.transactVoid(tr -> CollabDoc.reconcile(tr, r.doc, type, step.get("desired"), base), null);
          String got = r.outbox.size() > before ? Base64.getEncoder().encodeToString(r.last) : null;
          String want = step.get("update").isNull() ? null : step.get("update").asText();
          assertThat(got).as(name + " step " + stepNo + " update").isEqualTo(want);
        }
        case "deliver" -> {
          Replica from = reps.get(step.get("from").asInt());
          Replica to = reps.get(step.get("to").asInt());
          for (byte[] u : from.outbox) {
            to.doc.applyUpdate(u, "remote");
          }
          from.outbox.clear();
        }
        case "sync" -> sync(reps.get(step.get("a").asInt()).doc, reps.get(step.get("b").asInt()).doc);
        case "syncAll" -> {
          for (int a = 0; a < reps.size(); a++) {
            for (int b = a + 1; b < reps.size(); b++) {
              sync(reps.get(a).doc, reps.get(b).doc);
            }
          }
        }
        default -> throw new IllegalStateException(step.toString());
      }
    }
    for (int i = 0; i < reps.size(); i++) {
      JsonNode want = s.get("final").get(i);
      YDoc d = reps.get(i).doc;
      assertThat(d.hasPending()).isFalse();
      assertThat(CollabDoc.canonical(CollabDoc.materialize(d, type, CollabDoc.Mode.DISPLAY))).as(name + " replica " + i + " display").isEqualTo(CollabDoc.canonical(want.get("display")));
      JsonNode storage = CollabDoc.materialize(d, type, CollabDoc.Mode.STORAGE);
      assertThat(CollabDoc.canonical(storage)).as(name + " replica " + i + " storage").isEqualTo(CollabDoc.canonical(want.get("storage")));
      // What the server would persist passes the strict content schema.
      ContentSchemas.parse(type, storage);
    }
  }

  private static void sync(YDoc a, YDoc b) {
    byte[] forB = a.encodeStateAsUpdate(b.encodeStateVector());
    byte[] forA = b.encodeStateAsUpdate(a.encodeStateVector());
    b.applyUpdate(forB, "remote");
    a.applyUpdate(forA, "remote");
  }
}
