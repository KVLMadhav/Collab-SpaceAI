package com.collabspace.notification;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;

import org.springframework.http.CacheControl;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import com.collabspace.common.Check;
import com.collabspace.identity.Actor;
import com.collabspace.identity.Auth;
import com.fasterxml.jackson.databind.JsonNode;

/**
 * Every route acts on the CALLER's
 * notifications; no route accepts a user id.
 */
@RestController
@RequestMapping("/api/v1/notifications")
public class NotificationController {
  private static final Pattern ID = Pattern.compile("^\\d{1,19}$");

  private final NotificationService notifications;
  private final NotificationStreams streams;

  public NotificationController(NotificationService notifications, NotificationStreams streams) {
    this.notifications = notifications;
    this.streams = streams;
  }

  private static String idQuery(Check c, String name, String raw) {
    if (raw != null && !ID.matcher(raw).matches()) {
      c.issue("querystring/" + name, "Invalid string: must match pattern /^\\d{1,19}$/");
      return null;
    }
    return raw;
  }

  @GetMapping
  public NotificationService.PageDto list(Auth auth, @RequestParam(required = false) String limit,
                                          @RequestParam(required = false) String before, @RequestParam(required = false) String unread) {
    Check c = new Check();
    int lim = c.queryInt("limit", limit, 1, 100, 30);
    String b = idQuery(c, "before", before);
    String u = c.queryEnum("unread", unread, java.util.Set.of("true", "false"), null);
    c.done();
    Actor actor = auth.actor();
    return notifications.list(actor.userId(), lim, b, "true".equals(u));
  }

  @GetMapping("/unread-count")
  public NotificationService.UnreadDto unreadCount(Auth auth) {
    return new NotificationService.UnreadDto(notifications.unreadCount(auth.actor().userId()));
  }

  @PostMapping("/read")
  public NotificationService.UnreadDto markRead(Auth auth, @RequestBody(required = false) JsonNode raw) {
    Check c = new Check();
    JsonNode body = c.object(raw);
    List<String> ids = new ArrayList<>();
    JsonNode arr = body.get("ids");
    if (arr == null || !arr.isArray()) {
      c.issue("body/ids", arr == null ? "Invalid input: expected array, received undefined" : "Invalid input: expected array");
    } else if (arr.isEmpty()) {
      c.issue("body/ids", "Too small: expected array to have >=1 items");
    } else if (arr.size() > 100) {
      c.issue("body/ids", "Too big: expected array to have <=100 items");
    } else {
      for (int i = 0; i < arr.size(); i++) {
        JsonNode v = arr.get(i);
        if (!v.isTextual() || !ID.matcher(v.asText()).matches()) c.issue("body/ids/" + i, "Invalid string: must match pattern /^\\d{1,19}$/");
        else ids.add(v.asText());
      }
    }
    c.strict(body, "ids");
    c.done();
    Actor actor = auth.actor();
    return notifications.markRead(actor.userId(), ids);
  }

  @PostMapping("/read-all")
  public NotificationService.UnreadDto markAllRead(Auth auth, @RequestBody(required = false) JsonNode raw) {
    Check c = new Check();
    JsonNode body = c.object(raw);
    String upTo = null;
    JsonNode v = body.get("upTo");
    if (v != null) {
      if (!v.isTextual() || !ID.matcher(v.asText()).matches()) c.issue("body/upTo", "Invalid string: must match pattern /^\\d{1,19}$/");
      else upTo = v.asText();
    }
    c.strict(body, "upTo");
    c.done();
    Actor actor = auth.actor();
    return notifications.markAllRead(actor.userId(), upTo);
  }

  @GetMapping("/preferences")
  public Map<String, List<NotificationService.PreferenceDto>> preferences(Auth auth) {
    return Map.of("items", notifications.preferences(auth.actor().userId()));
  }

  @PutMapping("/preferences")
  public Map<String, List<NotificationService.PreferenceDto>> updatePreferences(Auth auth, @RequestBody(required = false) JsonNode raw) {
    Check c = new Check();
    JsonNode body = c.object(raw);
    List<NotificationService.PreferenceInput> items = new ArrayList<>();
    JsonNode arr = body.get("items");
    if (arr == null || !arr.isArray()) {
      c.issue("body/items", arr == null ? "Invalid input: expected array, received undefined" : "Invalid input: expected array");
    } else if (arr.isEmpty()) {
      c.issue("body/items", "Too small: expected array to have >=1 items");
    } else if (arr.size() > 10) {
      c.issue("body/items", "Too big: expected array to have <=10 items");
    } else {
      for (int i = 0; i < arr.size(); i++) {
        JsonNode it = arr.get(i);
        String path = "body/items/" + i;
        if (!it.isObject()) {
          c.issue(path, "Invalid input: expected object");
          continue;
        }
        boolean ok = true;
        for (var names = it.fieldNames(); names.hasNext();) {
          String f = names.next();
          if (!f.equals("type") && !f.equals("inApp") && !f.equals("email")) {
            c.issue(path, "Unrecognized key: \"" + f + "\"");
            ok = false;
          }
        }
        JsonNode type = it.get("type");
        if (type == null || !type.isTextual() || !NotificationService.TYPES.contains(type.asText())) {
          c.issue(path + "/type", "Invalid option: expected one of " + String.join("|", NotificationService.TYPES));
          ok = false;
        }
        JsonNode inApp = it.get("inApp");
        if (inApp == null || !inApp.isBoolean()) {
          c.issue(path + "/inApp", "Invalid input: expected boolean");
          ok = false;
        }
        JsonNode email = it.get("email");
        if (email != null && !email.isBoolean()) {
          c.issue(path + "/email", "Invalid input: expected boolean");
          ok = false;
        }
        if (ok) items.add(new NotificationService.PreferenceInput(type.asText(), inApp.asBoolean(), email != null && email.asBoolean()));
      }
    }
    c.strict(body, "items");
    c.done();
    Actor actor = auth.actor();
    return Map.of("items", notifications.updatePreferences(actor, items));
  }

  /**
   * Live stream (Server-Sent Events). {@code Last-Event-ID} (sent by EventSource on reconnect) or
   * {@code ?after=} replays what was missed.
   */
  @GetMapping("/stream")
  public ResponseEntity<?> stream(Auth auth, @RequestParam(required = false) String after,
                                  @RequestHeader(value = "Last-Event-ID", required = false) String lastEventId) {
    Check c = new Check();
    String a = idQuery(c, "after", after);
    c.done();
    Actor actor = auth.actor();
    if (streams.draining()) {
      return ResponseEntity.status(503).header("Retry-After", "3").contentType(MediaType.APPLICATION_JSON)
          .body(Map.of("error", Map.of("code", "SHUTTING_DOWN", "message", "The server is restarting")));
    }
    String last = lastEventId != null && ID.matcher(lastEventId).matches() ? lastEventId : a;
    NotificationStreams.Stream s = streams.open(actor.userId(), actor.sessionId(), last);
    if (s == null) {
      return ResponseEntity.status(429).contentType(MediaType.APPLICATION_JSON)
          .body(Map.of("error", Map.of("code", "TOO_MANY_STREAMS", "message", "Too many open notification streams")));
    }
    return ResponseEntity.ok()
        .contentType(MediaType.TEXT_EVENT_STREAM)
        .cacheControl(CacheControl.noCache().noTransform())
        .header("X-Accel-Buffering", "no")
        .header("X-Content-Type-Options", "nosniff")
        .body(s.emitter());
  }
}
