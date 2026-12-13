package com.collabspace.collab.yjs;

import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collections;
import java.util.List;
import java.util.Random;
import java.util.stream.Stream;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.Arguments;
import org.junit.jupiter.params.provider.MethodSource;

/**
 * Replays updates recorded from the real yjs 13.6.33 (src/test/node/yjs-fixtures.mjs) and checks that
 * the Java document reaches the same state, whatever order the updates arrive in.
 */
class YDocDifferentialTest {
  private static final ObjectMapper M = new ObjectMapper();

  static Stream<Arguments> scenarios() throws Exception {
    try (InputStream in = YDocDifferentialTest.class.getResourceAsStream("/yjs/fixtures.json")) {
      JsonNode root = M.readTree(in);
      List<Arguments> out = new ArrayList<>();
      root.get("scenarios").forEach(s -> out.add(Arguments.of(s.get("seed").asInt(), s)));
      return out.stream();
    }
  }

  static String snapshot(YDoc doc) {
    return text(tree(doc));
  }

  static String text(JsonNode n) {
    try {
      return M.writeValueAsString(n);
    } catch (Exception e) {
      throw new IllegalStateException(e);
    }
  }

  static JsonNode tree(YDoc doc) {
    ObjectNode out = M.createObjectNode();
    out.set("m", Fixtures.toJson(doc.getMap("m")));
    out.set("m2", Fixtures.toJson(doc.getMap("m2")));
    out.put("t", doc.getText("t").toString());
    out.put("t2", doc.getText("t2").toString());
    return out;
  }

  private static List<byte[]> updates(JsonNode scenario) {
    List<byte[]> list = new ArrayList<>();
    scenario.get("updates").forEach(u -> list.add(Base64.getDecoder().decode(u.asText())));
    return list;
  }

  private static YDoc replay(List<byte[]> updates) {
    YDoc doc = new YDoc();
    for (byte[] u : updates) {
      doc.applyUpdate(u, "test");
    }
    return doc;
  }

  @ParameterizedTest(name = "seed {0}")
  @MethodSource("scenarios")
  void convergesWithYjsInAnyOrder(int seed, JsonNode scenario) {
    String expected = text(scenario.get("expected"));
    List<byte[]> updates = updates(scenario);

    YDoc inOrder = replay(updates);
    assertThat(snapshot(inOrder)).isEqualTo(expected);
    assertThat(inOrder.hasPending()).isFalse();

    List<byte[]> reversed = new ArrayList<>(updates);
    Collections.reverse(reversed);
    YDoc reverse = replay(reversed);
    assertThat(snapshot(reverse)).isEqualTo(expected);
    assertThat(reverse.hasPending()).isFalse();

    List<byte[]> shuffled = new ArrayList<>(updates);
    Collections.shuffle(shuffled, new Random(seed));
    assertThat(snapshot(replay(shuffled))).isEqualTo(expected);

    YDoc merged = new YDoc();
    merged.applyUpdate(Base64.getDecoder().decode(scenario.get("merged").asText()), "test");
    assertThat(snapshot(merged)).isEqualTo(expected);

    // Java's own encoding round-trips, in full and as a diff against a partial state.
    YDoc copy = new YDoc();
    copy.applyUpdate(inOrder.encodeStateAsUpdate(), "test");
    assertThat(snapshot(copy)).isEqualTo(expected);
    YDoc partial = replay(updates.subList(0, updates.size() / 2));
    partial.applyUpdate(inOrder.encodeStateAsUpdate(partial.encodeStateVector()), "test");
    assertThat(snapshot(partial)).isEqualTo(expected);
    assertThat(partial.encodeStateAsUpdate()).isEqualTo(inOrder.encodeStateAsUpdate());
  }
}
