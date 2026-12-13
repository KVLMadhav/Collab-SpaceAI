package com.collabspace.collab.yjs;

import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Random;
import org.junit.jupiter.api.Test;

/**
 * Concurrent local edits on several Java documents converge. The updates are also written to
 * target/yjs-java-updates.json so src/test/node/verify-java-updates.mjs can check that yjs reads them.
 */
class YDocLocalEditsTest {
  private static final ObjectMapper M = new ObjectMapper();
  private static final String[] WORDS = {"a", "bc", "héllo", "😀", "x y", "\n", "Ω", ""};

  private static void randomOp(Random r, YDoc doc) {
    doc.transactVoid(tr -> {
      int n = 1 + r.nextInt(3);
      for (int k = 0; k < n; k++) {
        double op = r.nextDouble();
        YType text = doc.getText(r.nextBoolean() ? "t" : "t2");
        if (op < 0.35) {
          text.insert(tr, r.nextInt(text.length() + 1), WORDS[r.nextInt(WORDS.length)]);
        } else if (op < 0.55) {
          if (text.length() > 0) {
            int i = r.nextInt(text.length());
            text.deleteText(tr, i, Math.min(text.length() - i, 1 + r.nextInt(4)));
          }
        } else if (op < 0.7) {
          YType m = doc.getMap(r.nextBoolean() ? "m" : "m2");
          JsonNode[] values = {M.valueToTree(1), M.valueToTree(2.5), M.valueToTree("s"), M.nullNode(), M.valueToTree(List.of(1, "a")), M.valueToTree(1L << 40)};
          m.set(tr, "k" + r.nextInt(4), values[r.nextInt(values.length)]);
        } else if (op < 0.8) {
          YType m = doc.getMap("m");
          String key = "n" + r.nextInt(2);
          YType nested = m.getType(key);
          if (nested == null || r.nextBoolean()) {
            nested = m.setType(tr, key, YType.MAP);
            nested.set(tr, "v", M.valueToTree(r.nextInt(100)));
            YType t = nested.setType(tr, "text", YType.TEXT);
            t.insert(tr, 0, WORDS[r.nextInt(WORDS.length)]);
          } else if (nested.getType("text") != null) {
            YType t = nested.getType("text");
            t.insert(tr, r.nextInt(t.length() + 1), "z");
          }
        } else {
          doc.getMap(r.nextBoolean() ? "m" : "m2").delete(tr, "k" + r.nextInt(4));
        }
      }
    }, "local");
  }

  @Test
  void concurrentJavaEditsConverge() throws Exception {
    ArrayNode out = M.createArrayNode();
    for (int seed = 1; seed <= 30; seed++) {
      Random r = new Random(seed);
      int clients = 2 + seed % 3;
      List<YDoc> docs = new ArrayList<>();
      List<String> updates = new ArrayList<>();
      for (int i = 0; i < clients; i++) {
        YDoc d = new YDoc();
        d.onUpdate((u, origin) -> {
          if ("local".equals(origin)) {
            updates.add(Base64.getEncoder().encodeToString(u));
          }
        });
        docs.add(d);
      }
      for (int step = 0; step < 40 + seed * 2; step++) {
        randomOp(r, docs.get(r.nextInt(clients)));
        if (r.nextDouble() < 0.3) {
          YDoc a = docs.get(r.nextInt(clients));
          YDoc b = docs.get(r.nextInt(clients));
          b.applyUpdate(a.encodeStateAsUpdate(b.encodeStateVector()), "sync");
        }
      }
      for (YDoc a : docs) {
        for (YDoc b : docs) {
          b.applyUpdate(a.encodeStateAsUpdate(), "sync");
        }
      }
      String expected = YDocDifferentialTest.snapshot(docs.get(0));
      for (YDoc d : docs) {
        assertThat(YDocDifferentialTest.snapshot(d)).isEqualTo(expected);
      }
      YDoc replay = new YDoc();
      updates.forEach(u -> replay.applyUpdate(Base64.getDecoder().decode(u), "replay"));
      assertThat(YDocDifferentialTest.snapshot(replay)).isEqualTo(expected);
      ObjectNode s = out.addObject();
      s.put("seed", seed);
      s.set("updates", M.valueToTree(updates));
      s.set("expected", M.readTree(expected));
      s.put("merged", Base64.getEncoder().encodeToString(docs.get(0).encodeStateAsUpdate()));
    }
    Files.writeString(Path.of("target", "yjs-java-updates.json"), M.writeValueAsString(out));
  }
}
