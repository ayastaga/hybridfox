/* webkit_host: the WebKit engine of HybridFox (WebKitGTK).
 *
 * Speaks the same line protocol as chromium_host: JSON commands on stdin,
 * "@@"-prefixed JSON events on stdout. Each WebKit "tab" is a WebKitWebView
 * in a GtkPlug living in an X11 container window that sits over the content
 * area of a Firefox window.
 *
 * Profiles ("jars"): "normal" and "private" are both ephemeral WebKit
 * contexts (nothing is written to disk). Sign-ins come from Firefox's cookie
 * jar, mirrored both ways. The private context is replaced at every new
 * private session. Sites kept separate ("site:example.com",
 * "private-site:example.com") get a context each that Firefox never
 * mirrors: nothing goes in from Firefox, nothing comes out.
 */
#include <X11/Xatom.h>
#include <X11/Xlib.h>
#include <X11/Xutil.h>
#include <gdk/gdkx.h>
#include <gtk/gtk.h>
#include <gtk/gtkx.h>
#include <json-glib/json-glib.h>
#include <libsoup/soup.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <webkit2/webkit2.h>

/* ------------------------------------------------------------------ out -- */

static void emit(JsonBuilder *b) {
  json_builder_end_object(b);
  JsonGenerator *g = json_generator_new();
  JsonNode *root = json_builder_get_root(b);
  json_generator_set_root(g, root);
  gchar *s = json_generator_to_data(g, NULL);
  fprintf(stdout, "@@%s\n", s);
  fflush(stdout);
  g_free(s);
  json_node_unref(root);
  g_object_unref(g);
  g_object_unref(b);
}

static JsonBuilder *event(const char *name, int id) {
  JsonBuilder *b = json_builder_new();
  json_builder_begin_object(b);
  json_builder_set_member_name(b, "event");
  json_builder_add_string_value(b, name);
  if (id >= 0) {
    json_builder_set_member_name(b, "id");
    json_builder_add_int_value(b, id);
  }
  return b;
}

static void add_str(JsonBuilder *b, const char *k, const char *v) {
  json_builder_set_member_name(b, k);
  json_builder_add_string_value(b, v ? v : "");
}
static void add_int(JsonBuilder *b, const char *k, gint64 v) {
  json_builder_set_member_name(b, k);
  json_builder_add_int_value(b, v);
}
static void add_bool(JsonBuilder *b, const char *k, gboolean v) {
  json_builder_set_member_name(b, k);
  json_builder_add_boolean_value(b, v);
}
static void add_double(JsonBuilder *b, const char *k, double v) {
  json_builder_set_member_name(b, k);
  json_builder_add_double_value(b, v);
}

static void log_msg(const char *msg) {
  JsonBuilder *b = event("log", -1);
  add_str(b, "msg", msg);
  emit(b);
}

/* Fields of a command. One that is missing, or of the wrong kind, gives the
 * fallback: json-glib's own getters hand back NULL for a "string" that
 * isn't one, and the code below would read through it. */
static JsonNode *value_of(JsonObject *o, const char *k) {
  JsonNode *n = o ? json_object_get_member(o, k) : NULL;
  return n && JSON_NODE_HOLDS_VALUE(n) ? n : NULL;
}
static const char *str_of(JsonObject *o, const char *k, const char *fallback) {
  JsonNode *n = value_of(o, k);
  const char *s = n && json_node_get_value_type(n) == G_TYPE_STRING ? json_node_get_string(n) : NULL;
  return s ? s : fallback;
}
static double double_of(JsonObject *o, const char *k, double fallback) {
  JsonNode *n = value_of(o, k);
  GType t = n ? json_node_get_value_type(n) : G_TYPE_INVALID;
  if (t == G_TYPE_INT64) return (double)json_node_get_int(n);
  if (t == G_TYPE_DOUBLE) return json_node_get_double(n);
  return fallback;
}
static gint64 int_of(JsonObject *o, const char *k, gint64 fallback) {
  JsonNode *n = value_of(o, k);
  GType t = n ? json_node_get_value_type(n) : G_TYPE_INVALID;
  if (t == G_TYPE_INT64) return json_node_get_int(n);
  if (t == G_TYPE_DOUBLE) {
    double d = json_node_get_double(n);
    return d >= -2147483648.0 && d <= 2147483647.0 ? (gint64)d : fallback;
  }
  return fallback;
}
static gboolean bool_of(JsonObject *o, const char *k, gboolean fallback) {
  JsonNode *n = value_of(o, k);
  return n && json_node_get_value_type(n) == G_TYPE_BOOLEAN ? json_node_get_boolean(n) : fallback;
}
static JsonArray *array_of(JsonObject *o, const char *k) {
  JsonNode *n = o ? json_object_get_member(o, k) : NULL;
  return n && JSON_NODE_HOLDS_ARRAY(n) ? json_node_get_array(n) : NULL;
}

static gboolean g_quitting = FALSE;

/* -------------------------------------------------------------- sandbox -- */
/* WebKit's sandbox runs each page's process inside bubblewrap (bwrap), away
 * from your files and the other processes. WebKitGTK leaves it off unless
 * asked, and when asked it must work: a web process that can't be sandboxed
 * doesn't start. So try bwrap first, with the kind of sandbox WebKit makes
 * (its own user, process and mount namespaces), and turn the sandbox on
 * only where that works. It doesn't where unprivileged user namespaces are
 * restricted and bwrap has no exemption.
 *
 * HYBRID_WEBKIT_SANDBOX=0 keeps it off, =1 turns it on without trying. */
static gboolean g_sandbox = FALSE;

static gboolean bwrap_works(char **why) {
  char *argv[] = {"bwrap", "--unshare-all", "--share-net", "--die-with-parent", "--ro-bind", "/", "/",
                  "--dev", "/dev", "--proc", "/proc", "true", NULL};
  int status = 0;
  gchar *err_text = NULL;
  GError *err = NULL;
  if (!g_spawn_sync(NULL, argv, NULL, G_SPAWN_SEARCH_PATH | G_SPAWN_STDOUT_TO_DEV_NULL, NULL, NULL, NULL, &err_text,
                    &status, &err)) {
    *why = g_strdup(err->message);
    g_error_free(err);
    return FALSE;
  }
  gboolean ok = WIFEXITED(status) && WEXITSTATUS(status) == 0;
  if (!ok) *why = g_strdup(err_text && *err_text ? g_strstrip(err_text) : "bwrap failed");
  g_free(err_text);
  return ok;
}

static void decide_sandbox(void) {
  const char *want = getenv("HYBRID_WEBKIT_SANDBOX");
  if (want && !strcmp(want, "0")) {
    g_sandbox = FALSE;
  } else if (want && !strcmp(want, "1")) {
    g_sandbox = TRUE;
  } else {
    char *why = NULL;
    g_sandbox = bwrap_works(&why);
    if (!g_sandbox) {
      char *msg = g_strdup_printf("sandbox off: bwrap can't make one here (%s)", why ? why : "?");
      log_msg(msg);
      g_free(msg);
    }
    g_free(why);
  }
}

/* Every jar's context is made here, so all of them are sandboxed alike. */
static WebKitWebContext *new_context(void) {
  /* Ephemeral: cookies, storage, cache and history stay in memory. */
  WebKitWebContext *context = webkit_web_context_new_ephemeral();
  if (g_sandbox) webkit_web_context_set_sandbox_enabled(context, TRUE);
  return context;
}
static double g_scale = 1.0;  /* Firefox's device scale */

/* ------------------------------------------------------------------ X11 -- */

static Display *dpy;

typedef struct {
  int id;
  Window parent, focus_target;
  int off_x, off_y;
} Win;
static GHashTable *wins; /* id -> Win* */

static char *get_name(Window w) {
  Atom net = XInternAtom(dpy, "_NET_WM_NAME", True);
  Atom utf8 = XInternAtom(dpy, "UTF8_STRING", True);
  if (net != None && utf8 != None) {
    Atom type;
    int format;
    unsigned long n, after;
    unsigned char *data = NULL;
    if (XGetWindowProperty(dpy, w, net, 0, 1024, False, utf8, &type, &format, &n, &after, &data) == Success && data) {
      char *out = g_strndup((char *)data, n);
      XFree(data);
      return out;
    }
    if (data) XFree(data);
  }
  char *name = NULL;
  if (XFetchName(dpy, w, &name) && name) {
    char *out = g_strdup(name);
    XFree(name);
    return out;
  }
  return NULL;
}

static Window find_by_title(Window w, const char *marker, int depth) {
  if (depth > 5) return 0;
  if (depth > 0) {
    char *name = get_name(w);
    gboolean hit = name && strstr(name, marker);
    g_free(name);
    if (hit) return w;
  }
  Window root, parent, *children = NULL;
  unsigned int n = 0;
  Window found = 0;
  if (XQueryTree(dpy, w, &root, &parent, &children, &n)) {
    for (unsigned int i = 0; i < n && !found; i++) found = find_by_title(children[i], marker, depth + 1);
    if (children) XFree(children);
  }
  return found;
}

static void compute_layout(Win *win) {
  win->off_x = win->off_y = 0;
  win->focus_target = 0;
  Window root, parent, *children = NULL;
  unsigned int n = 0;
  long best = 0;
  if (XQueryTree(dpy, win->parent, &root, &parent, &children, &n)) {
    for (unsigned int i = 0; i < n; i++) {
      XWindowAttributes a;
      if (!XGetWindowAttributes(dpy, children[i], &a)) continue;
      if (a.class == InputOnly && a.width == 1 && a.height == 1) {
        if (!win->focus_target) win->focus_target = children[i];
        continue;
      }
      if (a.class == InputOutput && a.map_state == IsViewable && !a.override_redirect &&
          (long)a.width * a.height > best) {
        best = (long)a.width * a.height;
        win->off_x = a.x;
        win->off_y = a.y;
      }
    }
    if (children) XFree(children);
  }
  const char *e;
  if ((e = getenv("HYBRID_OFFSET_X"))) win->off_x += atoi(e);
  if ((e = getenv("HYBRID_OFFSET_Y"))) win->off_y += atoi(e);
}

static Window top_ancestor(Window w) {
  Window cur = w;
  for (int i = 0; i < 8; i++) {
    Window root, parent, *children = NULL;
    unsigned int n = 0;
    if (!XQueryTree(dpy, cur, &root, &parent, &children, &n)) return 0;
    if (children) XFree(children);
    if (parent == root || parent == 0) return cur;
    cur = parent;
  }
  return cur;
}

/* ----------------------------------------------------------------- jars -- */

typedef struct {
  char *name;
  WebKitWebContext *context;
  GHashTable *snapshot;       /* key -> SoupCookie* (what both sides agree on) */
  GHashTable *recent_firefox; /* key -> double* time */
  gboolean sync_on, poll_running, poll_again, retired;
  int ops_inflight;
  GArray *flush_reqs;
} Jar;
static GHashTable *jars; /* name -> Jar* */
static GPtrArray *retired_jars;

static double now_secs(void) { return g_get_real_time() / 1e6; }

static char *cookie_key(SoupCookie *c) {
  return g_strdup_printf("%s\t%s\t%s", soup_cookie_get_domain(c), soup_cookie_get_path(c), soup_cookie_get_name(c));
}

static double cookie_expires(SoupCookie *c) {
  GDateTime *dt = soup_cookie_get_expires(c);
  return dt ? (double)g_date_time_to_unix(dt) : 0;
}

/* Equal for mirroring purposes. SameSite counts, so a SameSite-only change
   reaches the other engines too. */
static gboolean same_cookie(SoupCookie *a, SoupCookie *b) {
  gboolean sa = soup_cookie_get_expires(a) == NULL, sb = soup_cookie_get_expires(b) == NULL;
  return g_strcmp0(soup_cookie_get_value(a), soup_cookie_get_value(b)) == 0 &&
         soup_cookie_get_secure(a) == soup_cookie_get_secure(b) &&
         soup_cookie_get_http_only(a) == soup_cookie_get_http_only(b) && sa == sb &&
         soup_cookie_get_same_site_policy(a) == soup_cookie_get_same_site_policy(b) &&
         (sa || fabs(cookie_expires(a) - cookie_expires(b)) < 120);
}

static const char *same_site_name(SoupSameSitePolicy p) {
  switch (p) {
    case SOUP_SAME_SITE_POLICY_NONE: return "none";
    case SOUP_SAME_SITE_POLICY_LAX: return "lax";
    case SOUP_SAME_SITE_POLICY_STRICT: return "strict";
  }
  return "unset";
}

static SoupCookie *cookie_from_json(JsonObject *o) {
  const char *domain = str_of(o, "domain", "");
  const char *path = str_of(o, "path", "/");
  SoupCookie *c = soup_cookie_new(str_of(o, "name", ""),
                                  str_of(o, "value", ""), domain,
                                  *path ? path : "/", -1);
  soup_cookie_set_secure(c, bool_of(o, "secure", FALSE));
  soup_cookie_set_http_only(c, bool_of(o, "httpOnly", FALSE));
  if (!bool_of(o, "session", TRUE)) {
    GDateTime *dt = g_date_time_new_from_unix_utc((gint64)double_of(o, "expires", 0));
    if (dt) {
      soup_cookie_set_expires(c, dt);
      g_date_time_unref(dt);
    }
  }
  const char *ss = str_of(o, "sameSite", "unset");
  if (!strcmp(ss, "none")) soup_cookie_set_same_site_policy(c, SOUP_SAME_SITE_POLICY_NONE);
  else if (!strcmp(ss, "strict")) soup_cookie_set_same_site_policy(c, SOUP_SAME_SITE_POLICY_STRICT);
  else soup_cookie_set_same_site_policy(c, SOUP_SAME_SITE_POLICY_LAX);
  return c;
}

static void emit_cookie(const char *ev, Jar *jar, SoupCookie *c) {
  JsonBuilder *b = event(ev, -1);
  add_str(b, "jar", jar->name);
  add_str(b, "domain", soup_cookie_get_domain(c));
  add_str(b, "path", soup_cookie_get_path(c));
  add_str(b, "name", soup_cookie_get_name(c));
  add_str(b, "value", soup_cookie_get_value(c));
  add_bool(b, "secure", soup_cookie_get_secure(c));
  add_bool(b, "httpOnly", soup_cookie_get_http_only(c));
  add_bool(b, "session", soup_cookie_get_expires(c) == NULL);
  add_double(b, "expires", cookie_expires(c));
  add_str(b, "sameSite", same_site_name(soup_cookie_get_same_site_policy(c)));
  emit(b);
}

static WebKitCookieManager *jar_cookies(Jar *jar) {
  return webkit_website_data_manager_get_cookie_manager(webkit_web_context_get_website_data_manager(jar->context));
}

static void jar_poll(Jar *jar);

/* WebKit says when a jar's cookies change, so a cookie a page sets reaches
 * Firefox straight away instead of at the next poll_tick (which stays, as a
 * safety net). Writes that came from Firefox arrive here too; the poll
 * recognises those (recently_from_firefox) and doesn't send them back. */
static void on_cookies_changed(WebKitCookieManager *m, gpointer user) {
  Jar *jar = user;
  if (jar->sync_on) jar_poll(jar);
}

static void on_download_started(WebKitWebContext *context, WebKitDownload *d, gpointer u);

static Jar *get_jar(const char *name) {
  Jar *jar = g_hash_table_lookup(jars, name);
  if (jar) return jar;
  jar = g_new0(Jar, 1);
  jar->name = g_strdup(name);
  jar->context = new_context();
  g_signal_connect(jar->context, "download-started", G_CALLBACK(on_download_started), NULL);
  webkit_cookie_manager_set_accept_policy(jar_cookies(jar), WEBKIT_COOKIE_POLICY_ACCEPT_NO_THIRD_PARTY);
  g_signal_connect(jar_cookies(jar), "changed", G_CALLBACK(on_cookies_changed), jar);
  jar->snapshot = g_hash_table_new_full(g_str_hash, g_str_equal, g_free, (GDestroyNotify)soup_cookie_free);
  jar->recent_firefox = g_hash_table_new_full(g_str_hash, g_str_equal, g_free, g_free);
  jar->flush_reqs = g_array_new(FALSE, FALSE, sizeof(int));
  g_hash_table_insert(jars, g_strdup(name), jar);
  return jar;
}

static void mark_recent(Jar *jar, const char *key) {
  double *t = g_new(double, 1);
  *t = now_secs();
  g_hash_table_replace(jar->recent_firefox, g_strdup(key), t);
}

static gboolean recently_from_firefox(Jar *jar, const char *key, double now) {
  double *t = g_hash_table_lookup(jar->recent_firefox, key);
  return t && now - *t < 3;
}

typedef struct {
  Jar *jar;
  GCallback done; /* void (*)(gpointer) */
  gpointer data;
} OpCtx;

static void op_finished(GObject *src, GAsyncResult *res, gpointer user) {
  OpCtx *ctx = user;
  GError *err = NULL;
  /* add/delete share the boolean finish signature */
  webkit_cookie_manager_add_cookie_finish(WEBKIT_COOKIE_MANAGER(src), res, &err);
  if (err) g_error_free(err);
  ctx->jar->ops_inflight--;
  if (ctx->done) ((void (*)(gpointer))ctx->done)(ctx->data);
  g_free(ctx);
}

static void delete_finished(GObject *src, GAsyncResult *res, gpointer user) {
  OpCtx *ctx = user;
  GError *err = NULL;
  webkit_cookie_manager_delete_cookie_finish(WEBKIT_COOKIE_MANAGER(src), res, &err);
  if (err) g_error_free(err);
  ctx->jar->ops_inflight--;
  if (ctx->done) ((void (*)(gpointer))ctx->done)(ctx->data);
  g_free(ctx);
}

static void jar_apply(Jar *jar, SoupCookie *c, GCallback done, gpointer data) {
  char *key = cookie_key(c);
  mark_recent(jar, key);
  SoupCookie *have = g_hash_table_lookup(jar->snapshot, key);
  if (jar->retired || (have && same_cookie(have, c))) {
    g_free(key);
    soup_cookie_free(c);
    if (done) ((void (*)(gpointer))done)(data);
    return;
  }
  g_hash_table_replace(jar->snapshot, key, soup_cookie_copy(c));
  OpCtx *ctx = g_new0(OpCtx, 1);
  ctx->jar = jar;
  ctx->done = done;
  ctx->data = data;
  jar->ops_inflight++;
  webkit_cookie_manager_add_cookie(jar_cookies(jar), c, NULL, op_finished, ctx);
  soup_cookie_free(c);
}

static void jar_delete(Jar *jar, SoupCookie *c) {
  char *key = cookie_key(c);
  mark_recent(jar, key);
  if (jar->retired || !g_hash_table_remove(jar->snapshot, key)) {
    g_free(key);
    soup_cookie_free(c);
    return;
  }
  g_free(key);
  OpCtx *ctx = g_new0(OpCtx, 1);
  ctx->jar = jar;
  jar->ops_inflight++;
  webkit_cookie_manager_delete_cookie(jar_cookies(jar), c, NULL, delete_finished, ctx);
  soup_cookie_free(c);
}

static void jar_poll(Jar *jar);

/* Debugging and tests: the jar's cookies straight from WebKit's store (not
   from what the mirroring believes), as one "cookies" event. */
static void dump_finished(GObject *src, GAsyncResult *res, gpointer user) {
  char *name = user;
  GList *list = webkit_cookie_manager_get_all_cookies_finish(WEBKIT_COOKIE_MANAGER(src), res, NULL);
  JsonBuilder *b = event("cookies", -1);
  add_str(b, "jar", name);
  json_builder_set_member_name(b, "cookies");
  json_builder_begin_array(b);
  for (GList *l = list; l; l = l->next) {
    SoupCookie *c = l->data;
    json_builder_begin_object(b);
    add_str(b, "domain", soup_cookie_get_domain(c));
    add_str(b, "path", soup_cookie_get_path(c));
    add_str(b, "name", soup_cookie_get_name(c));
    add_str(b, "value", soup_cookie_get_value(c));
    add_str(b, "sameSite", same_site_name(soup_cookie_get_same_site_policy(c)));
    add_bool(b, "httpOnly", soup_cookie_get_http_only(c));
    json_builder_end_object(b);
  }
  json_builder_end_array(b);
  emit(b);
  g_list_free_full(list, (GDestroyNotify)soup_cookie_free);
  g_free(name);
}

static void poll_finished(GObject *src, GAsyncResult *res, gpointer user) {
  Jar *jar = user;
  GError *err = NULL;
  GList *list = webkit_cookie_manager_get_all_cookies_finish(WEBKIT_COOKIE_MANAGER(src), res, &err);
  if (err) g_error_free(err);
  jar->poll_running = FALSE;
  double now = now_secs();
  GHashTable *current = g_hash_table_new_full(g_str_hash, g_str_equal, g_free, NULL);
  for (GList *l = list; l; l = l->next) g_hash_table_insert(current, cookie_key(l->data), l->data);
  if (jar->sync_on && !jar->retired) {
    GHashTableIter it;
    gpointer k, v;
    g_hash_table_iter_init(&it, current);
    while (g_hash_table_iter_next(&it, &k, &v)) {
      SoupCookie *have = g_hash_table_lookup(jar->snapshot, k);
      if (have && same_cookie(have, v)) continue;
      if (recently_from_firefox(jar, k, now)) continue; /* our own write landing */
      g_hash_table_replace(jar->snapshot, g_strdup(k), soup_cookie_copy(v));
      emit_cookie("cookie-set", jar, v);
    }
    GPtrArray *gone = g_ptr_array_new_with_free_func(g_free);
    g_hash_table_iter_init(&it, jar->snapshot);
    while (g_hash_table_iter_next(&it, &k, &v)) {
      if (g_hash_table_contains(current, k) || recently_from_firefox(jar, k, now)) continue;
      emit_cookie("cookie-del", jar, v);
      g_ptr_array_add(gone, g_strdup(k));
    }
    for (guint i = 0; i < gone->len; i++) g_hash_table_remove(jar->snapshot, g_ptr_array_index(gone, i));
    g_ptr_array_free(gone, TRUE);
  }
  g_hash_table_destroy(current);
  g_list_free_full(list, (GDestroyNotify)soup_cookie_free);
  for (guint i = 0; i < jar->flush_reqs->len; i++) {
    JsonBuilder *b = event("cookies-flushed", -1);
    add_str(b, "jar", jar->name);
    add_int(b, "req", g_array_index(jar->flush_reqs, int, i));
    emit(b);
  }
  g_array_set_size(jar->flush_reqs, 0);
  if (jar->poll_again) {
    jar->poll_again = FALSE;
    jar_poll(jar);
  }
}

static void jar_poll(Jar *jar) {
  if (jar->retired) return;
  if (jar->poll_running) {
    jar->poll_again = TRUE;
    return;
  }
  jar->poll_running = TRUE;
  webkit_cookie_manager_get_all_cookies(jar_cookies(jar), NULL, poll_finished, jar);
}

static gboolean poll_tick(gpointer unused) {
  if (g_quitting) return G_SOURCE_REMOVE;
  GHashTableIter it;
  gpointer k, v;
  g_hash_table_iter_init(&it, jars);
  while (g_hash_table_iter_next(&it, &k, &v))
    if (((Jar *)v)->sync_on) jar_poll(v);
  return G_SOURCE_CONTINUE;
}

typedef struct {
  Jar *jar;
  int remaining;
} ReplaceCtx;

static void replace_one_done(gpointer user) {
  ReplaceCtx *rc = user;
  if (--rc->remaining > 0) return;
  rc->jar->sync_on = TRUE;
  JsonBuilder *b = event("cookies-ready", -1);
  add_str(b, "jar", rc->jar->name);
  add_int(b, "count", g_hash_table_size(rc->jar->snapshot));
  emit(b);
  g_free(rc);
}

static void jar_replace(Jar *jar, JsonArray *arr) {
  /* The context is fresh and ephemeral at startup, so "replace" means load. */
  jar->sync_on = FALSE;
  g_hash_table_remove_all(jar->snapshot);
  guint n = arr ? json_array_get_length(arr) : 0;
  ReplaceCtx *rc = g_new0(ReplaceCtx, 1);
  rc->jar = jar;
  rc->remaining = n + 1; /* +1 so an empty list still finishes */
  for (guint i = 0; i < n; i++) {
    /* Anything that isn't a cookie record is skipped, not read. */
    if (!JSON_NODE_HOLDS_OBJECT(json_array_get_element(arr, i))) {
      replace_one_done(rc);
      continue;
    }
    jar_apply(jar, cookie_from_json(json_array_get_object_element(arr, i)), G_CALLBACK(replace_one_done), rc);
  }
  replace_one_done(rc);
}

/* ----------------------------------------------------------------- tabs -- */

typedef struct {
  int id;
  int win;
  char *jar;
  int x, y, w, h;
  gboolean visible;
  Window container;
  GtkWidget *plug;
  WebKitWebView *view;
  double zoom; /* user zoom factor (Firefox's steps) */
  int problems; /* "problem" events sent for the current page load */
} Tab;

static GHashTable *tabs; /* id -> Tab* */
static int focused_tab = -1;
static int next_popup_id = 2000000;

static Win *win_for(Tab *t) { return g_hash_table_lookup(wins, GINT_TO_POINTER(t->win)); }

static Window create_container(Tab *t) {
  Win *win = win_for(t);
  if (!win) return 0;
  int scr = DefaultScreen(dpy);
  Visual *vis = DefaultVisual(dpy, scr);
  XSetWindowAttributes a = {0};
  a.colormap = XCreateColormap(dpy, win->parent, vis, AllocNone);
  a.background_pixel = WhitePixel(dpy, scr);
  a.border_pixel = 0;
  Window c = XCreateWindow(dpy, win->parent, t->x + win->off_x, t->y + win->off_y, MAX(1, t->w), MAX(1, t->h), 0,
                           DefaultDepth(dpy, scr), InputOutput, vis, CWColormap | CWBackPixel | CWBorderPixel, &a);
  XFlush(dpy);
  return c;
}

static void apply_zoom(Tab *t) {
  /* WebKitGTK only supports integer device scales; cover the rest with zoom
     so pages match Firefox's size. */
  int gdk_scale = gdk_window_get_scale_factor(gtk_widget_get_window(t->plug)) ?: 1;
  webkit_web_view_set_zoom_level(t->view, t->zoom * g_scale / gdk_scale);
}

static void apply_geometry(Tab *t) {
  Win *win = win_for(t);
  if (!win || !t->container) return;
  int w = MAX(1, t->w), h = MAX(1, t->h);
  XMoveResizeWindow(dpy, t->container, t->x + win->off_x, t->y + win->off_y, w, h);
  GdkWindow *gw = gtk_widget_get_window(t->plug);
  if (gw) {
    XMoveResizeWindow(dpy, GDK_WINDOW_XID(gw), 0, 0, w, h);
    /* Our container isn't an XEMBED socket, so nobody else maps the plug. */
    XMapWindow(dpy, GDK_WINDOW_XID(gw));
  }
  int gs = gw ? (gdk_window_get_scale_factor(gw) ?: 1) : 1;
  gtk_window_resize(GTK_WINDOW(t->plug), MAX(1, w / gs), MAX(1, h / gs));
  if (t->visible) XMapRaised(dpy, t->container);
  else XUnmapWindow(dpy, t->container);
  XFlush(dpy);
  /* WebKit goes by its own widget, not our container: left shown, the page
   * of a tab nobody sees keeps drawing and running its timers at full
   * speed. Hidden, WebKit treats it as a background tab (the page sees
   * document.visibilityState "hidden", as in Chromium tabs). */
  if (t->visible) gtk_widget_show(GTK_WIDGET(t->view));
  else gtk_widget_hide(GTK_WIDGET(t->view));
}

static void focus_firefox(int win_id) {
  focused_tab = -1;
  Win *win = g_hash_table_lookup(wins, GINT_TO_POINTER(win_id));
  if (!win) return;
  XSetInputFocus(dpy, win->focus_target ? win->focus_target : win->parent, RevertToParent, CurrentTime);
  XFlush(dpy);
}

static void focus_tab(Tab *t) {
  if (!t->visible) return;
  focused_tab = t->id;
  GdkWindow *gw = gtk_widget_get_window(t->plug);
  if (gw) {
    XSetInputFocus(dpy, GDK_WINDOW_XID(gw), RevertToParent, CurrentTime);
    XFlush(dpy);
  }
  gtk_widget_grab_focus(GTK_WIDGET(t->view));
}

static unsigned int last_buttons = 0;

static gboolean poll_pointer(gpointer unused) {
  if (g_quitting) return G_SOURCE_REMOVE;
  if (g_hash_table_size(wins) == 0) return G_SOURCE_CONTINUE;
  Window root = DefaultRootWindow(dpy), root_ret, top;
  int rx, ry, wx, wy;
  unsigned int mask = 0;
  if (!XQueryPointer(dpy, root, &root_ret, &top, &rx, &ry, &wx, &wy, &mask)) return G_SOURCE_CONTINUE;
  unsigned int buttons = mask & (Button1Mask | Button2Mask | Button3Mask);
  if (buttons && !last_buttons && top) {
    GHashTableIter it;
    gpointer k, v;
    g_hash_table_iter_init(&it, wins);
    while (g_hash_table_iter_next(&it, &k, &v)) {
      Win *win = v;
      if (top_ancestor(win->parent) != top) continue;
      int px = 0, py = 0;
      Window dummy;
      XTranslateCoordinates(dpy, root, win->parent, rx, ry, &px, &py, &dummy);
      int lx = px - win->off_x, ly = py - win->off_y;
      Tab *hit = NULL;
      GHashTableIter ti;
      gpointer tk, tv;
      g_hash_table_iter_init(&ti, tabs);
      while (g_hash_table_iter_next(&ti, &tk, &tv)) {
        Tab *t = tv;
        if (t->win != win->id || !t->visible) continue;
        if (lx >= t->x && ly >= t->y && lx < t->x + t->w && ly < t->y + t->h) {
          hit = t;
          break;
        }
      }
      if (hit && hit->id != focused_tab) focus_tab(hit);
      else if (!hit && focused_tab >= 0) focus_firefox(win->id);
      break;
    }
  }
  last_buttons = buttons;
  return G_SOURCE_CONTINUE;
}

/* --------------------------------------------------- privacy (navigation) -- */
/* Page loads wait for Firefox's Safe Browsing verdict, like Chromium tabs. */

typedef struct {
  int tab;
  char *url;
  WebKitPolicyDecision *decision;
} Check;
static GHashTable *checks; /* req -> Check* */
static int next_check = 1;

static void resolve_check(int req, const char *reason) {
  Check *c = g_hash_table_lookup(checks, GINT_TO_POINTER(req));
  if (!c) return;
  if (reason && *reason) {
    webkit_policy_decision_ignore(c->decision);
    JsonBuilder *b = event("unsafe", c->tab);
    add_str(b, "url", c->url);
    add_str(b, "kind", "navigation");
    add_str(b, "reason", reason);
    emit(b);
  } else {
    webkit_policy_decision_use(c->decision);
  }
  g_object_unref(c->decision);
  g_free(c->url);
  g_hash_table_remove(checks, GINT_TO_POINTER(req));
}

/* Firefox didn't answer in time. This host only checks page loads, and a
   stalled check must never make browsing impossible, so the load goes ahead
   (Chromium tabs do the same for page loads; see chromium_host.cc). */
static gboolean check_timeout(gpointer req) {
  Check *c = g_hash_table_lookup(checks, req);
  if (c) {
    JsonBuilder *b = event("check-timeout", c->tab);
    add_str(b, "url", c->url);
    add_str(b, "kind", "navigation");
    add_bool(b, "allowed", TRUE);
    emit(b);
    char *msg = g_strdup_printf("privacy check timed out, allowed: %s", c->url);
    log_msg(msg);
    g_free(msg);
    resolve_check(GPOINTER_TO_INT(req), "");
  }
  return G_SOURCE_REMOVE;
}

/* --------------------------------------------------------------- dialogs -- */

static GHashTable *dialogs; /* req -> WebKitScriptDialog* */
static int next_dialog = 1;

/* ------------------------------------------------ camera and microphone -- */
/* A page asked for the camera or microphone. Firefox decides (its saved
 * permissions for the site, or by asking) and answers with a
 * permission-reply command. */

typedef struct {
  int tab;
  WebKitPermissionRequest *request;
} MediaRequest;
static GHashTable *media_requests; /* req -> MediaRequest* */
static int next_media_request = 1;

static void media_request_free(gpointer p) {
  MediaRequest *r = p;
  g_object_unref(r->request); /* unanswered, WebKit takes it as "deny" */
  g_free(r);
}

static gboolean media_request_of_tab(gpointer key, gpointer value, gpointer tab_id) {
  return ((MediaRequest *)value)->tab == GPOINTER_TO_INT(tab_id);
}

/* ----------------------------------------------------------- tab events -- */

static Tab *tab_for_view(WebKitWebView *v) { return g_object_get_data(G_OBJECT(v), "hybrid-tab"); }

/* ------------------------------------------------------------ downloads -- */
/* Each download is saved into the folder Firefox downloads to (the shell
 * says which, with a "downloads" command; until then, the user's own
 * Downloads folder) and reported to the shell, which shows it and lists it
 * among Firefox's. */

static char *download_dir;    /* from the shell */
static GHashTable *downloads; /* number -> WebKitDownload*, while running */
static int next_download = 1;

static const char *downloads_folder(void) {
  if (download_dir) return download_dir;
  const char *d = g_get_user_special_dir(G_USER_DIRECTORY_DOWNLOAD);
  return d ? d : g_get_home_dir();
}

/* Where a new file called |suggested| goes in |dir|. The name comes from a
 * site: nothing in it may lead out of the folder or hide the file, and a
 * file already there is never written over (" (1)", " (2)"... before the
 * extension instead). */
static char *free_path(const char *dir, const char *suggested) {
  GString *name = g_string_new(suggested ? suggested : "");
  for (gsize i = 0; i < name->len; i++)
    if (name->str[i] == '/' || (unsigned char)name->str[i] < 0x20) name->str[i] = '_';
  while (name->len && name->str[0] == '.') g_string_erase(name, 0, 1);
  if (!name->len) g_string_assign(name, "download");
  const char *dot = strrchr(name->str, '.');
  gboolean has_ext = dot && dot != name->str;
  char *stem = has_ext ? g_strndup(name->str, dot - name->str) : g_strdup(name->str);
  char *ext = g_strdup(has_ext ? dot : "");
  char *path = g_build_filename(dir, name->str, NULL);
  for (int n = 1; n < 1000 && g_file_test(path, G_FILE_TEST_EXISTS); n++) {
    g_free(path);
    char *numbered = g_strdup_printf("%s (%d)%s", stem, n, ext);
    path = g_build_filename(dir, numbered, NULL);
    g_free(numbered);
  }
  g_free(stem);
  g_free(ext);
  g_string_free(name, TRUE);
  return path;
}

static void emit_download(WebKitDownload *d, const char *state, const char *reason) {
  /* Kept as id + 1, so that "none" is 0. */
  int tab = GPOINTER_TO_INT(g_object_get_data(G_OBJECT(d), "hybrid-tab")) - 1;
  const char *path = g_object_get_data(G_OBJECT(d), "hybrid-path");
  WebKitURIRequest *request = webkit_download_get_request(d);
  WebKitURIResponse *response = webkit_download_get_response(d);
  JsonBuilder *b = event("download", tab);
  add_int(b, "dl", GPOINTER_TO_INT(g_object_get_data(G_OBJECT(d), "hybrid-dl")));
  add_str(b, "state", state);
  add_str(b, "url", request ? webkit_uri_request_get_uri(request) : "");
  add_str(b, "path", path);
  char *base = path ? g_path_get_basename(path) : NULL;
  add_str(b, "name", base);
  g_free(base);
  add_str(b, "mime", response ? webkit_uri_response_get_mime_type(response) : "");
  add_double(b, "received", (double)webkit_download_get_received_data_length(d));
  add_double(b, "total", response ? (double)webkit_uri_response_get_content_length(response) : 0);
  if (reason && *reason) add_str(b, "reason", reason);
  emit(b);
}

static gboolean on_download_destination(WebKitDownload *d, gchar *suggested, gpointer u) {
  const char *dir = downloads_folder();
  g_mkdir_with_parents(dir, 0755); /* Firefox makes its folder on first use too */
  char *path = free_path(dir, suggested);
  char *uri = g_filename_to_uri(path, NULL, NULL);
  if (!uri) {
    g_free(path);
    webkit_download_cancel(d);
    return TRUE;
  }
  webkit_download_set_destination(d, uri);
  g_free(uri);
  g_object_set_data_full(G_OBJECT(d), "hybrid-path", path, g_free);
  emit_download(d, "started", NULL);
  return TRUE;
}

static void on_download_failed(WebKitDownload *d, GError *err, gpointer u) {
  gboolean cancelled = err && g_error_matches(err, WEBKIT_DOWNLOAD_ERROR, WEBKIT_DOWNLOAD_ERROR_CANCELLED_BY_USER);
  g_object_set_data(G_OBJECT(d), "hybrid-ended", GINT_TO_POINTER(1));
  emit_download(d, cancelled ? "canceled" : "failed", err ? err->message : "");
}

static void on_download_finished(WebKitDownload *d, gpointer u) {
  /* WebKit says "finished" after "failed" as well. */
  if (!g_object_get_data(G_OBJECT(d), "hybrid-ended")) emit_download(d, "done", NULL);
  g_hash_table_remove(downloads, g_object_get_data(G_OBJECT(d), "hybrid-dl"));
}

static void on_download_started(WebKitWebContext *context, WebKitDownload *d, gpointer u) {
  int dl = next_download++;
  WebKitWebView *v = webkit_download_get_web_view(d);
  Tab *t = v ? tab_for_view(v) : NULL;
  g_object_set_data(G_OBJECT(d), "hybrid-dl", GINT_TO_POINTER(dl));
  g_object_set_data(G_OBJECT(d), "hybrid-tab", GINT_TO_POINTER(t ? t->id + 1 : 0));
  g_hash_table_insert(downloads, GINT_TO_POINTER(dl), g_object_ref(d));
  g_signal_connect(d, "decide-destination", G_CALLBACK(on_download_destination), NULL);
  g_signal_connect(d, "failed", G_CALLBACK(on_download_failed), NULL);
  g_signal_connect(d, "finished", G_CALLBACK(on_download_finished), NULL);
}

/* ------------------------------------------------------------------ eval -- */
/* The shell runs a script in a tab's page and gets its value back, as JSON
 * text: to compare layouts between engines, keep the scroll position across
 * an engine switch, fill a saved login. */

#define MAX_EVAL_RESULT (2 * 1024 * 1024)

typedef struct {
  int tab, req;
} EvalWait;

static void eval_finished(GObject *src, GAsyncResult *res, gpointer user) {
  EvalWait *w = user;
  JSCValue *v = webkit_web_view_call_async_javascript_function_finish(WEBKIT_WEB_VIEW(src), res, NULL);
  char *json = v && jsc_value_is_string(v) ? jsc_value_to_string(v) : NULL;
  gboolean ok = json && strlen(json) <= MAX_EVAL_RESULT;
  JsonBuilder *b = event("eval-result", w->tab);
  add_int(b, "req", w->req);
  add_bool(b, "ok", ok);
  add_str(b, "json", ok ? json : "");
  emit(b);
  g_free(json);
  if (v) g_object_unref(v);
  g_free(w);
}

static void eval_in_view(WebKitWebView *view, int tab, int req, const char *code) {
  EvalWait *w = g_new0(EvalWait, 1);
  w->tab = tab;
  w->req = req;
  /* The value as JSON text, whatever it is, once any promise has settled. */
  char *body = g_strdup_printf("return JSON.stringify(await (%s)) ?? 'null';", code);
  webkit_web_view_call_async_javascript_function(view, body, -1, NULL, NULL, NULL, NULL, eval_finished, w);
  g_free(body);
}

/* ---------------------------------------------------------- find in page -- */

static void emit_find(WebKitFindController *fc, guint count) {
  Tab *t = tab_for_view(webkit_find_controller_get_web_view(fc));
  if (!t) return;
  JsonBuilder *b = event("find", t->id);
  add_int(b, "count", count);
  add_int(b, "active", 0); /* WebKit doesn't say which match is selected */
  add_bool(b, "final", TRUE);
  emit(b);
}
/* Moving to the next or previous match, WebKit reports "1 found", not how
 * many there are: the number from the search itself is kept and said again. */
static void on_found_text(WebKitFindController *fc, guint count, gpointer u) {
  guint known = GPOINTER_TO_UINT(g_object_get_data(G_OBJECT(fc), "hybrid-count"));
  if (g_object_get_data(G_OBJECT(fc), "hybrid-stepping") && known) count = known;
  else g_object_set_data(G_OBJECT(fc), "hybrid-count", GUINT_TO_POINTER(count));
  emit_find(fc, count);
}
static void on_find_failed(WebKitFindController *fc, gpointer u) {
  g_object_set_data(G_OBJECT(fc), "hybrid-count", NULL);
  emit_find(fc, 0);
}

/* -------------------------------------------------------------- printing -- */
/* A page is printed by writing it out as a PDF, which Firefox then opens and
 * prints: its print dialog, its printers. */

static void emit_printed(WebKitPrintOperation *op, gboolean ok) {
  if (g_object_get_data(G_OBJECT(op), "hybrid-reported")) return;
  g_object_set_data(G_OBJECT(op), "hybrid-reported", GINT_TO_POINTER(1));
  JsonBuilder *b = event("printed", GPOINTER_TO_INT(g_object_get_data(G_OBJECT(op), "hybrid-tab")));
  add_str(b, "path", g_object_get_data(G_OBJECT(op), "hybrid-path"));
  add_bool(b, "ok", ok);
  emit(b);
}
static void on_print_failed(WebKitPrintOperation *op, GError *err, gpointer u) { emit_printed(op, FALSE); }
static void on_print_finished(WebKitPrintOperation *op, gpointer u) {
  emit_printed(op, TRUE); /* after "failed" too; reported once */
  g_object_unref(op);
}

static void print_to_pdf(Tab *t, const char *path) {
  char *uri = g_path_is_absolute(path) ? g_filename_to_uri(path, NULL, NULL) : NULL;
  if (!uri) {
    JsonBuilder *b = event("printed", t->id);
    add_str(b, "path", path);
    add_bool(b, "ok", FALSE);
    emit(b);
    return;
  }
  WebKitPrintOperation *op = webkit_print_operation_new(t->view);
  GtkPrintSettings *ps = gtk_print_settings_new();
  /* GTK's own "printer" that writes a file; never the default printer,
   * which would put the page on paper. Its name is translated. */
  gtk_print_settings_set_printer(ps, g_dgettext("gtk30", "Print to File"));
  gtk_print_settings_set(ps, GTK_PRINT_SETTINGS_OUTPUT_FILE_FORMAT, "pdf");
  gtk_print_settings_set(ps, GTK_PRINT_SETTINGS_OUTPUT_URI, uri);
  webkit_print_operation_set_print_settings(op, ps);
  g_object_unref(ps);
  g_free(uri);
  g_object_set_data(G_OBJECT(op), "hybrid-tab", GINT_TO_POINTER(t->id));
  g_object_set_data_full(G_OBJECT(op), "hybrid-path", g_strdup(path), g_free);
  g_signal_connect(op, "failed", G_CALLBACK(on_print_failed), NULL);
  g_signal_connect(op, "finished", G_CALLBACK(on_print_finished), NULL);
  webkit_print_operation_print(op);
}

/* ---------------------------------------------------------- HTTP sign-in -- */
/* A site (or proxy) asking for a name and password. Firefox asks the user
 * and answers with an auth-reply command. */

typedef struct {
  int tab;
  WebKitAuthenticationRequest *request;
} AuthWait;
static GHashTable *auths; /* req -> AuthWait* */
static int next_auth = 1;

static void auth_wait_free(gpointer p) {
  AuthWait *a = p;
  g_object_unref(a->request);
  g_free(a);
}

static gboolean auth_of_tab(gpointer key, gpointer value, gpointer tab_id) {
  AuthWait *a = value;
  if (a->tab != GPOINTER_TO_INT(tab_id)) return FALSE;
  webkit_authentication_request_cancel(a->request);
  return TRUE;
}

static gboolean on_authenticate(WebKitWebView *v, WebKitAuthenticationRequest *request, gpointer u) {
  Tab *t = tab_for_view(v);
  if (!t) return FALSE;
  int req = next_auth++;
  AuthWait *a = g_new0(AuthWait, 1);
  a->tab = t->id;
  a->request = g_object_ref(request);
  g_hash_table_insert(auths, GINT_TO_POINTER(req), a);
  JsonBuilder *b = event("auth", t->id);
  add_int(b, "req", req);
  add_bool(b, "proxy", webkit_authentication_request_is_for_proxy(request));
  add_str(b, "host", webkit_authentication_request_get_host(request));
  add_int(b, "port", webkit_authentication_request_get_port(request));
  add_str(b, "realm", webkit_authentication_request_get_realm(request));
  add_str(b, "scheme", "");
  emit(b);
  return TRUE;
}

static void on_title(WebKitWebView *v, GParamSpec *p, gpointer u) {
  Tab *t = tab_for_view(v);
  if (!t) return;
  JsonBuilder *b = event("title", t->id);
  add_str(b, "title", webkit_web_view_get_title(v));
  emit(b);
}

static void on_uri(WebKitWebView *v, GParamSpec *p, gpointer u) {
  Tab *t = tab_for_view(v);
  if (!t) return;
  JsonBuilder *b = event("url", t->id);
  add_str(b, "url", webkit_web_view_get_uri(v));
  emit(b);
}

/* -------------------------------------------------------- page problems -- */
/* What went wrong on a tab's page, for the shell's per-engine comparison:
 * uncaught errors (kind "error") and failed requests (kind "request"). Text
 * and addresses come from the page: capped here, and treated as plain text
 * by the shell. */

#define MAX_PROBLEMS_PER_LOAD 200
#define MAX_PROBLEM_TEXT 1000

static void add_clipped(JsonBuilder *b, const char *k, const char *v) {
  char *cut = g_strndup(v ? v : "", MAX_PROBLEM_TEXT);
  char *valid = g_utf8_make_valid(cut, -1); /* the cut may have split a character */
  add_str(b, k, valid);
  g_free(valid);
  g_free(cut);
}

static void emit_problem(int tab_id, const char *kind, const char *text, const char *source, int line,
                         const char *url, int status) {
  Tab *t = g_hash_table_lookup(tabs, GINT_TO_POINTER(tab_id));
  if (!t || ++t->problems > MAX_PROBLEMS_PER_LOAD) return;
  JsonBuilder *b = event("problem", t->id);
  add_str(b, "kind", kind);
  add_clipped(b, "text", text);
  if (source && *source) add_clipped(b, "source", source);
  if (line > 0) add_int(b, "line", line);
  if (url && *url) add_clipped(b, "url", url);
  if (status > 0) add_int(b, "status", status);
  emit(b);
}

/* WebKitGTK has no signal for a page's errors, so a script injected into
 * each page reports them: uncaught errors, unhandled rejections and
 * console.error, as a JSON string {text, source, line}. A page can post to
 * the same handler itself; that only lets it misreport its own errors. */
static const char PROBLEM_SCRIPT[] =
    "(function(){"
    "var post=function(o){try{window.webkit.messageHandlers.hybrid.postMessage(JSON.stringify(o));}catch(e){}};"
    "window.addEventListener('error',function(e){"
    "if(e&&e.message)post({text:String(e.message),source:String(e.filename||''),line:e.lineno|0});},true);"
    "window.addEventListener('unhandledrejection',function(e){var r=e.reason;"
    "post({text:'Unhandled rejection: '+String(r&&r.message||r)});});"
    "var ce=console.error;console.error=function(){"
    "try{post({text:Array.prototype.map.call(arguments,String).join(' ')});}catch(e){}"
    "return ce.apply(console,arguments);};"
    "})();";

static void on_problem_message(WebKitUserContentManager *m, WebKitJavascriptResult *result, gpointer tab_id) {
  JSCValue *value = webkit_javascript_result_get_js_value(result);
  if (!jsc_value_is_string(value)) return;
  char *text = jsc_value_to_string(value);
  JsonParser *p = json_parser_new();
  if (json_parser_load_from_data(p, text, -1, NULL) && JSON_NODE_HOLDS_OBJECT(json_parser_get_root(p))) {
    JsonObject *o = json_node_get_object(json_parser_get_root(p));
    JsonNode *t = json_object_get_member(o, "text");
    JsonNode *s = json_object_get_member(o, "source");
    JsonNode *l = json_object_get_member(o, "line");
    if (t && json_node_get_value_type(t) == G_TYPE_STRING) {
      emit_problem(GPOINTER_TO_INT(tab_id), "error", json_node_get_string(t),
                   s && json_node_get_value_type(s) == G_TYPE_STRING ? json_node_get_string(s) : "",
                   l && json_node_get_value_type(l) == G_TYPE_INT64 ? (int)json_node_get_int(l) : 0, "", 0);
    }
  }
  g_object_unref(p);
  g_free(text);
}

/* One manager per tab, so a message says which tab it came from. (A popup
 * shares its opener's, so its errors are reported for the opener.) */
static WebKitUserContentManager *new_problem_watcher(int tab_id) {
  WebKitUserContentManager *m = webkit_user_content_manager_new();
  WebKitUserScript *script = webkit_user_script_new(PROBLEM_SCRIPT, WEBKIT_USER_CONTENT_INJECT_TOP_FRAME,
                                                    WEBKIT_USER_SCRIPT_INJECT_AT_DOCUMENT_START, NULL, NULL);
  webkit_user_content_manager_add_script(m, script);
  webkit_user_script_unref(script);
  g_signal_connect(m, "script-message-received::hybrid", G_CALLBACK(on_problem_message), GINT_TO_POINTER(tab_id));
  webkit_user_content_manager_register_script_message_handler(m, "hybrid");
  return m;
}

/* Requests: every resource a page loads, the page itself included. */
static void on_resource_failed(WebKitWebResource *r, GError *err, gpointer tab_id) {
  /* Cancelled: the user stopped the load, or it was replaced by another. */
  if (g_error_matches(err, WEBKIT_NETWORK_ERROR, WEBKIT_NETWORK_ERROR_CANCELLED)) return;
  emit_problem(GPOINTER_TO_INT(tab_id), "request", err && err->message ? err->message : "failed", "", 0,
               webkit_web_resource_get_uri(r), 0);
}

static void on_resource_finished(WebKitWebResource *r, gpointer tab_id) {
  WebKitURIResponse *response = webkit_web_resource_get_response(r);
  int status = response ? (int)webkit_uri_response_get_status_code(response) : 0;
  if (status < 400) return;
  char *text = g_strdup_printf("HTTP %d", status);
  emit_problem(GPOINTER_TO_INT(tab_id), "request", text, "", 0, webkit_web_resource_get_uri(r), status);
  g_free(text);
}

static void on_resource_started(WebKitWebView *v, WebKitWebResource *r, WebKitURIRequest *req, gpointer u) {
  Tab *t = tab_for_view(v);
  if (!t) return;
  g_signal_connect(r, "failed", G_CALLBACK(on_resource_failed), GINT_TO_POINTER(t->id));
  g_signal_connect(r, "finished", G_CALLBACK(on_resource_finished), GINT_TO_POINTER(t->id));
}

static void emit_loading(Tab *t, gboolean loading) {
  JsonBuilder *b = event("loading", t->id);
  add_bool(b, "loading", loading);
  add_bool(b, "canGoBack", webkit_web_view_can_go_back(t->view));
  add_bool(b, "canGoForward", webkit_web_view_can_go_forward(t->view));
  emit(b);
}

static void on_load_changed(WebKitWebView *v, WebKitLoadEvent ev, gpointer u) {
  Tab *t = tab_for_view(v);
  if (!t) return;
  if (ev == WEBKIT_LOAD_STARTED) {
    t->problems = 0; /* a new page: count afresh */
    emit_loading(t, TRUE);
  }
  if (ev == WEBKIT_LOAD_FINISHED) {
    emit_loading(t, FALSE);
    /* WebKitGTK doesn't expose the page's icon URL; use the site's default. */
    const char *uri = webkit_web_view_get_uri(v);
    GUri *g = uri ? g_uri_parse(uri, G_URI_FLAGS_NONE, NULL) : NULL;
    if (g && g_uri_get_host(g) && (!g_strcmp0(g_uri_get_scheme(g), "https") || !g_strcmp0(g_uri_get_scheme(g), "http"))) {
      char *fav = g_uri_get_port(g) > 0
                      ? g_strdup_printf("%s://%s:%d/favicon.ico", g_uri_get_scheme(g), g_uri_get_host(g), g_uri_get_port(g))
                      : g_strdup_printf("%s://%s/favicon.ico", g_uri_get_scheme(g), g_uri_get_host(g));
      JsonBuilder *b = event("favicon", t->id);
      add_str(b, "url", fav);
      emit(b);
      g_free(fav);
    }
    if (g) g_uri_unref(g);
  }
}

static gboolean on_decide_policy(WebKitWebView *v, WebKitPolicyDecision *d, WebKitPolicyDecisionType type, gpointer u) {
  Tab *t = tab_for_view(v);
  if (t && type == WEBKIT_POLICY_DECISION_TYPE_RESPONSE) {
    /* WebKit downloads what a site sends as an attachment, but drops a page
     * load it can't show (an archive sent without that header, say). The
     * other engines download those too. */
    WebKitResponsePolicyDecision *r = WEBKIT_RESPONSE_POLICY_DECISION(d);
    if (webkit_response_policy_decision_is_main_frame_main_resource(r) &&
        !webkit_response_policy_decision_is_mime_type_supported(r)) {
      webkit_policy_decision_download(d);
      return TRUE;
    }
    return FALSE;
  }
  if (!t || type != WEBKIT_POLICY_DECISION_TYPE_NAVIGATION_ACTION || getenv("HYBRID_NO_PROTECTION")) return FALSE;
  WebKitNavigationAction *a = webkit_navigation_policy_decision_get_navigation_action(WEBKIT_NAVIGATION_POLICY_DECISION(d));
  const char *uri = webkit_uri_request_get_uri(webkit_navigation_action_get_request(a));
  if (!uri || !(g_str_has_prefix(uri, "http://") || g_str_has_prefix(uri, "https://"))) return FALSE;
  int req = next_check++;
  Check *c = g_new0(Check, 1);
  c->tab = t->id;
  c->url = g_strdup(uri);
  c->decision = g_object_ref(d);
  g_hash_table_insert(checks, GINT_TO_POINTER(req), c);
  JsonBuilder *b = event("classify", t->id);
  add_int(b, "req", req);
  add_str(b, "kind", "navigation");
  add_str(b, "url", uri);
  add_str(b, "top", "");
  add_str(b, "jar", t->jar);
  emit(b);
  const char *ms = getenv("HYBRID_CHECK_TIMEOUT_MS");
  g_timeout_add(ms ? MAX(50, atoi(ms)) : 1500, check_timeout, GINT_TO_POINTER(req));
  return TRUE;
}

static gboolean on_script_dialog(WebKitWebView *v, WebKitScriptDialog *dialog, gpointer u) {
  Tab *t = tab_for_view(v);
  if (!t) return FALSE;
  int req = next_dialog++;
  g_hash_table_insert(dialogs, GINT_TO_POINTER(req), webkit_script_dialog_ref(dialog));
  const char *type = "alert";
  switch (webkit_script_dialog_get_dialog_type(dialog)) {
    case WEBKIT_SCRIPT_DIALOG_CONFIRM: type = "confirm"; break;
    case WEBKIT_SCRIPT_DIALOG_PROMPT: type = "prompt"; break;
    case WEBKIT_SCRIPT_DIALOG_BEFORE_UNLOAD_CONFIRM: type = "beforeunload"; break;
    default: break;
  }
  JsonBuilder *b = event("dialog", t->id);
  add_int(b, "req", req);
  add_str(b, "type", type);
  add_str(b, "message", webkit_script_dialog_get_message(dialog));
  add_str(b, "defaultText", webkit_script_dialog_get_dialog_type(dialog) == WEBKIT_SCRIPT_DIALOG_PROMPT
                                ? webkit_script_dialog_prompt_get_default_text(dialog) : "");
  add_str(b, "origin", webkit_web_view_get_uri(v));
  emit(b);
  return TRUE;
}

static gboolean on_permission_request(WebKitWebView *v, WebKitPermissionRequest *request, gpointer u) {
  Tab *t = tab_for_view(v);
  /* Everything else (location, notifications, the list of devices, screen
   * capture) is left unhandled, which WebKit takes as "deny". */
  if (!t || !WEBKIT_IS_USER_MEDIA_PERMISSION_REQUEST(request)) return FALSE;
  WebKitUserMediaPermissionRequest *m = WEBKIT_USER_MEDIA_PERMISSION_REQUEST(request);
  gboolean audio = webkit_user_media_permission_is_for_audio_device(m);
  gboolean video = webkit_user_media_permission_is_for_video_device(m);
  if (webkit_user_media_permission_is_for_display_device(m) || (!audio && !video)) return FALSE;
  int req = next_media_request++;
  MediaRequest *r = g_new0(MediaRequest, 1);
  r->tab = t->id;
  r->request = g_object_ref(request);
  g_hash_table_insert(media_requests, GINT_TO_POINTER(req), r);
  JsonBuilder *b = event("permission", t->id);
  add_int(b, "req", req);
  /* WebKit doesn't say which frame asked: the page answers for its frames. */
  add_str(b, "origin", webkit_web_view_get_uri(v));
  json_builder_set_member_name(b, "kinds");
  json_builder_begin_array(b);
  if (video) json_builder_add_string_value(b, "camera");
  if (audio) json_builder_add_string_value(b, "microphone");
  json_builder_end_array(b);
  emit(b);
  return TRUE;
}

/* Whether the page is using the camera or microphone right now, for the
 * shell's indicator. */
static void on_capture_state(GObject *o, GParamSpec *p, gpointer u) {
  WebKitWebView *v = WEBKIT_WEB_VIEW(o);
  Tab *t = tab_for_view(v);
  if (!t) return;
  JsonBuilder *b = event("media", t->id);
  add_bool(b, "camera", webkit_web_view_get_camera_capture_state(v) == WEBKIT_MEDIA_CAPTURE_STATE_ACTIVE);
  add_bool(b, "microphone", webkit_web_view_get_microphone_capture_state(v) == WEBKIT_MEDIA_CAPTURE_STATE_ACTIVE);
  emit(b);
}

static gboolean on_key(GtkWidget *w, GdkEventKey *e, gpointer u) {
  Tab *t = tab_for_view(WEBKIT_WEB_VIEW(w));
  if (!t) return FALSE;
  gboolean ctrl = e->state & GDK_CONTROL_MASK, shift = e->state & GDK_SHIFT_MASK, alt = e->state & GDK_MOD1_MASK;
  guint k = gdk_keyval_to_lower(e->keyval);
  const char *key = NULL;
  if (ctrl && k == GDK_KEY_t) key = shift ? "ctrl+shift+t" : "ctrl+t";
  else if (ctrl && k == GDK_KEY_w) key = "ctrl+w";
  else if (ctrl && k == GDK_KEY_l) key = "ctrl+l";
  else if (ctrl && k == GDK_KEY_n) key = shift ? "ctrl+shift+n" : "ctrl+n";
  else if (ctrl && shift && k == GDK_KEY_p) key = "ctrl+shift+p";
  else if (ctrl && (k == GDK_KEY_Tab || k == GDK_KEY_ISO_Left_Tab)) key = shift ? "ctrl+shift+tab" : "ctrl+tab";
  else if (ctrl && k == GDK_KEY_Page_Up) key = "ctrl+pageup";
  else if (ctrl && k == GDK_KEY_Page_Down) key = "ctrl+pagedown";
  else if (ctrl && alt && k == GDK_KEY_e) key = "ctrl+alt+e";
  else if (k == GDK_KEY_F6) key = "f6";
  else if (k == GDK_KEY_F5) key = shift ? "shift+f5" : "f5";
  else if (k == GDK_KEY_F12 || (ctrl && shift && k == GDK_KEY_i)) key = "devtools";
  else if (ctrl && !shift && !alt && k == GDK_KEY_f) key = "find";
  else if (k == GDK_KEY_F3 || (ctrl && k == GDK_KEY_g)) key = shift ? "find-previous" : "find-next";
  else if (ctrl && !shift && k == GDK_KEY_p) key = "print";
  else if (ctrl && k == GDK_KEY_r) key = shift ? "ctrl+shift+r" : "ctrl+r";
  else if (ctrl && (k == GDK_KEY_equal || k == GDK_KEY_plus || k == GDK_KEY_KP_Add)) key = "zoom-in";
  else if (ctrl && (k == GDK_KEY_minus || k == GDK_KEY_KP_Subtract)) key = "zoom-out";
  else if (ctrl && (k == GDK_KEY_0 || k == GDK_KEY_KP_0)) key = "zoom-reset";
  if (!key) return FALSE;
  JsonBuilder *b = event("shortcut", t->id);
  add_str(b, "key", key);
  emit(b);
  return TRUE;
}

static void destroy_tab(Tab *t, gboolean notify) {
  if (focused_tab == t->id) focused_tab = -1;
  int id = t->id;
  g_hash_table_foreach_remove(media_requests, media_request_of_tab, GINT_TO_POINTER(id));
  g_hash_table_foreach_remove(auths, auth_of_tab, GINT_TO_POINTER(id));
  /* A signal the view still sends while it goes must not find this tab. */
  if (t->view) g_object_set_data(G_OBJECT(t->view), "hybrid-tab", NULL);
  if (t->plug) gtk_widget_destroy(t->plug);
  if (t->container) {
    XDestroyWindow(dpy, t->container);
    XFlush(dpy);
  }
  g_free(t->jar);
  g_hash_table_remove(tabs, GINT_TO_POINTER(id));
  g_free(t);
  if (notify) emit(event("closed", id));
  if (g_quitting && g_hash_table_size(tabs) == 0) gtk_main_quit();
}

static void on_close(WebKitWebView *v, gpointer u) {
  Tab *t = tab_for_view(v);
  if (t) destroy_tab(t, TRUE);
}

static GtkWidget *on_create(WebKitWebView *v, WebKitNavigationAction *a, gpointer u);

static void wire_view(Tab *t) {
  g_object_set_data(G_OBJECT(t->view), "hybrid-tab", t);
  WebKitSettings *s = webkit_web_view_get_settings(t->view);
  webkit_settings_set_enable_smooth_scrolling(s, TRUE);
  webkit_settings_set_javascript_can_open_windows_automatically(s, FALSE);
  /* Camera and microphone for pages (getUserMedia); each use is asked of
   * Firefox, see on_permission_request. */
  webkit_settings_set_enable_media_stream(s, TRUE);
  /* WebKit's own inspector, opened by the "devtools" command. */
  webkit_settings_set_enable_developer_extras(s, TRUE);
  /* For tests: made-up devices, since a test machine has no camera. */
  if (getenv("HYBRID_WEBKIT_MOCK_CAPTURE")) webkit_settings_set_enable_mock_capture_devices(s, TRUE);
  g_signal_connect(t->view, "notify::title", G_CALLBACK(on_title), NULL);
  g_signal_connect(t->view, "notify::uri", G_CALLBACK(on_uri), NULL);
  g_signal_connect(t->view, "load-changed", G_CALLBACK(on_load_changed), NULL);
  g_signal_connect(t->view, "decide-policy", G_CALLBACK(on_decide_policy), NULL);
  g_signal_connect(t->view, "script-dialog", G_CALLBACK(on_script_dialog), NULL);
  g_signal_connect(t->view, "resource-load-started", G_CALLBACK(on_resource_started), NULL);
  g_signal_connect(t->view, "permission-request", G_CALLBACK(on_permission_request), NULL);
  g_signal_connect(t->view, "notify::camera-capture-state", G_CALLBACK(on_capture_state), NULL);
  g_signal_connect(t->view, "notify::microphone-capture-state", G_CALLBACK(on_capture_state), NULL);
  g_signal_connect(t->view, "key-press-event", G_CALLBACK(on_key), NULL);
  g_signal_connect(t->view, "close", G_CALLBACK(on_close), NULL);
  g_signal_connect(t->view, "create", G_CALLBACK(on_create), NULL);
  g_signal_connect(t->view, "authenticate", G_CALLBACK(on_authenticate), NULL);
  WebKitFindController *fc = webkit_web_view_get_find_controller(t->view);
  g_signal_connect(fc, "found-text", G_CALLBACK(on_found_text), NULL);
  g_signal_connect(fc, "failed-to-find-text", G_CALLBACK(on_find_failed), NULL);
}

static void place_tab(Tab *t) {
  t->container = create_container(t);
  t->plug = gtk_plug_new(t->container);
  gtk_container_add(GTK_CONTAINER(t->plug), GTK_WIDGET(t->view));
  gtk_widget_show_all(t->plug);
  apply_zoom(t);
  apply_geometry(t);
}

static void on_ready_to_show(WebKitWebView *v, gpointer u) {
  Tab *t = tab_for_view(v);
  if (t) apply_geometry(t);
}

/* A page opened a popup: keep it (window.opener works) and host it as a new
   tab in the opener's window. */
static GtkWidget *on_create(WebKitWebView *opener_view, WebKitNavigationAction *a, gpointer u) {
  Tab *opener = tab_for_view(opener_view);
  if (!opener) return NULL;
  Tab *t = g_new0(Tab, 1);
  t->id = next_popup_id++;
  t->win = opener->win;
  t->jar = g_strdup(opener->jar);
  t->x = opener->x;
  t->y = opener->y;
  t->w = opener->w;
  t->h = opener->h;
  t->zoom = 1;
  t->visible = FALSE;
  t->view = WEBKIT_WEB_VIEW(webkit_web_view_new_with_related_view(opener_view));
  g_hash_table_insert(tabs, GINT_TO_POINTER(t->id), t);
  wire_view(t);
  g_signal_connect(t->view, "ready-to-show", G_CALLBACK(on_ready_to_show), NULL);
  place_tab(t);
  const char *uri = webkit_uri_request_get_uri(webkit_navigation_action_get_request(a));
  JsonBuilder *b = event("popup", t->id);
  add_int(b, "opener", opener->id);
  add_str(b, "url", uri);
  add_bool(b, "background", FALSE);
  emit(b);
  return GTK_WIDGET(t->view);
}

/* ------------------------------------------------------------- commands -- */

static void handle_line(const char *line);

typedef struct {
  int win;
  char *marker;
  int attempt;
} AttachCtx;

static gboolean try_attach(gpointer user) {
  AttachCtx *ac = user;
  Window w = find_by_title(DefaultRootWindow(dpy), ac->marker, 0);
  if (!w) {
    if (++ac->attempt < 60) return G_SOURCE_CONTINUE;
    JsonBuilder *b = event("error", -1);
    add_int(b, "win", ac->win);
    add_str(b, "msg", "Firefox window not found. Is Firefox running on X11 (MOZ_ENABLE_WAYLAND=0)?");
    emit(b);
  } else {
    Win *win = g_new0(Win, 1);
    win->id = ac->win;
    win->parent = w;
    compute_layout(win);
    g_hash_table_replace(wins, GINT_TO_POINTER(ac->win), win);
    JsonBuilder *b = event("attached", -1);
    add_int(b, "win", ac->win);
    add_double(b, "xid", (double)w);
    add_int(b, "offsetX", win->off_x);
    add_int(b, "offsetY", win->off_y);
    add_bool(b, "focusProxy", win->focus_target != 0);
    emit(b);
  }
  g_free(ac->marker);
  g_free(ac);
  return G_SOURCE_REMOVE;
}

static void read_rect(JsonObject *c, Tab *t) {
  t->x = int_of(c, "x", t->x);
  t->y = int_of(c, "y", t->y);
  t->w = int_of(c, "w", t->w);
  t->h = int_of(c, "h", t->h);
}

static const char *jar_name(JsonObject *c) { return str_of(c, "jar", "normal"); }

/* Close a jar's tabs and drop its context (cookies, storage, cache). The Jar
 * stays allocated, inert, because cookie callbacks may still refer to it. */
static void retire_jar(const char *name) {
  GList *vals = g_hash_table_get_values(tabs);
  for (GList *l = vals; l; l = l->next)
    if (!g_strcmp0(((Tab *)l->data)->jar, name)) destroy_tab(l->data, TRUE);
  g_list_free(vals);
  Jar *j = g_hash_table_lookup(jars, name);
  if (!j) return;
  j->retired = TRUE;
  j->sync_on = FALSE;
  g_hash_table_steal(jars, name);
  g_ptr_array_add(retired_jars, j);
  g_clear_object(&j->context);
}

static int cookie_ops_inflight(void) {
  int n = 0;
  GHashTableIter it;
  gpointer k, v;
  g_hash_table_iter_init(&it, jars);
  while (g_hash_table_iter_next(&it, &k, &v)) n += ((Jar *)v)->ops_inflight;
  return n;
}

static gboolean retry_line(gpointer line) {
  handle_line(line);
  g_free(line);
  return G_SOURCE_REMOVE;
}

static void handle_line(const char *line) {
  JsonParser *p = json_parser_new();
  if (!json_parser_load_from_data(p, line, -1, NULL) || !JSON_NODE_HOLDS_OBJECT(json_parser_get_root(p))) {
    log_msg("bad command");
    g_object_unref(p);
    return;
  }
  JsonObject *c = json_node_get_object(json_parser_get_root(p));
  const char *cmd = str_of(c, "cmd", "");
  int id = int_of(c, "id", -1);
  Tab *t = id >= 0 ? g_hash_table_lookup(tabs, GINT_TO_POINTER(id)) : NULL;

  if (!strcmp(cmd, "attach")) {
    int win_id = int_of(c, "win", 0);
    const char *marker = str_of(c, "marker", "");
    if (!marker || !*marker) {
      /* No marker to look for (and an empty one is in every window's title). */
      JsonBuilder *b = event("error", -1);
      add_int(b, "win", win_id);
      add_str(b, "msg", "attach without a window marker");
      emit(b);
    } else {
      AttachCtx *ac = g_new0(AttachCtx, 1);
      ac->win = win_id;
      ac->marker = g_strdup(marker);
      g_timeout_add(50, try_attach, ac);
    }
  } else if (!strcmp(cmd, "detach")) {
    int win_id = int_of(c, "win", -1);
    GList *vals = g_hash_table_get_values(tabs);
    for (GList *l = vals; l; l = l->next)
      if (((Tab *)l->data)->win == win_id) destroy_tab(l->data, TRUE);
    g_list_free(vals);
    g_hash_table_remove(wins, GINT_TO_POINTER(win_id));
  } else if (!strcmp(cmd, "quit")) {
    g_quitting = TRUE;
    GList *vals = g_hash_table_get_values(tabs);
    for (GList *l = vals; l; l = l->next) destroy_tab(l->data, TRUE);
    g_list_free(vals);
    gtk_main_quit();
  } else if (!strcmp(cmd, "unfocus")) {
    focus_firefox(int_of(c, "win", -1));
  } else if (!strcmp(cmd, "downloads")) {
    /* The folder Firefox downloads to. Only a full path makes sense here. */
    const char *dir = str_of(c, "dir", "");
    if (g_path_is_absolute(dir)) {
      g_free(download_dir);
      download_dir = g_strdup(dir);
    }
  } else if (!strcmp(cmd, "headers")) {
    /* WebKitGTK has no way to add a header to every request: not followed. */
  } else if (!strcmp(cmd, "auth-reply")) {
    int req = int_of(c, "req", 0);
    AuthWait *a = g_hash_table_lookup(auths, GINT_TO_POINTER(req));
    if (a) {
      if (bool_of(c, "ok", FALSE)) {
        WebKitCredential *cred = webkit_credential_new(str_of(c, "user", ""), str_of(c, "password", ""),
                                                       WEBKIT_CREDENTIAL_PERSISTENCE_FOR_SESSION);
        webkit_authentication_request_authenticate(a->request, cred);
        webkit_credential_free(cred);
      } else {
        webkit_authentication_request_cancel(a->request);
      }
      g_hash_table_remove(auths, GINT_TO_POINTER(req));
    }
  } else if (!strcmp(cmd, "clear-storage")) {
    /* Firefox cleared its site data: the mirrored jars' storage and caches
     * go too (their cookies are Firefox's to replace). */
    GHashTableIter it;
    gpointer k, v;
    g_hash_table_iter_init(&it, jars);
    while (g_hash_table_iter_next(&it, &k, &v))
      if ((!strcmp(k, "normal") || !strcmp(k, "private")) && ((Jar *)v)->context)
        webkit_website_data_manager_clear(webkit_web_context_get_website_data_manager(((Jar *)v)->context),
                                          WEBKIT_WEBSITE_DATA_ALL & ~WEBKIT_WEBSITE_DATA_COOKIES, 0, NULL, NULL, NULL);
  } else if (!strcmp(cmd, "download-cancel")) {
    WebKitDownload *d = g_hash_table_lookup(downloads, GINT_TO_POINTER((int)int_of(c, "dl", 0)));
    if (d) webkit_download_cancel(d);
  } else if (!strcmp(cmd, "cookies-replace")) {
    jar_replace(get_jar(jar_name(c)), array_of(c, "cookies"));
  } else if (!strcmp(cmd, "cookie-set")) {
    jar_apply(get_jar(jar_name(c)), cookie_from_json(c), NULL, NULL);
  } else if (!strcmp(cmd, "cookie-del")) {
    jar_delete(get_jar(jar_name(c)), cookie_from_json(c));
  } else if (!strcmp(cmd, "cookies-flush")) {
    Jar *jar = get_jar(jar_name(c));
    int req = int_of(c, "req", 0);
    g_array_append_val(jar->flush_reqs, req);
    jar_poll(jar);
  } else if (!strcmp(cmd, "cookies-dump")) {
    Jar *jar = get_jar(jar_name(c));
    webkit_cookie_manager_get_all_cookies(jar_cookies(jar), NULL, dump_finished, g_strdup(jar->name));
  } else if (!strcmp(cmd, "private-end")) {
    /* The private jar and the private windows' separate sites. */
    GPtrArray *names = g_ptr_array_new_with_free_func(g_free);
    GHashTableIter it;
    gpointer k;
    g_hash_table_iter_init(&it, jars);
    while (g_hash_table_iter_next(&it, &k, NULL))
      if (!strcmp(k, "private") || g_str_has_prefix(k, "private-site:")) g_ptr_array_add(names, g_strdup(k));
    for (guint i = 0; i < names->len; i++) retire_jar(g_ptr_array_index(names, i));
    g_ptr_array_unref(names);
    retire_jar("private"); /* its tabs, even if the jar was never created */
    emit(event("private-ended", -1));
  } else if (!strcmp(cmd, "separate-clear")) {
    /* Firefox cleared all its cookies: clear the jars it doesn't mirror too,
     * the separate sites' and the containers' (private windows have no
     * containers). */
    gboolean priv = bool_of(c, "private", FALSE);
    GHashTableIter it;
    gpointer k, v;
    g_hash_table_iter_init(&it, jars);
    while (g_hash_table_iter_next(&it, &k, &v))
      if ((priv ? g_str_has_prefix(k, "private-site:")
                : g_str_has_prefix(k, "site:") || g_str_has_prefix(k, "container:")) &&
          ((Jar *)v)->context)
        webkit_website_data_manager_clear(webkit_web_context_get_website_data_manager(((Jar *)v)->context),
                                          WEBKIT_WEBSITE_DATA_COOKIES, 0, NULL, NULL, NULL);
  } else if (!strcmp(cmd, "jar-end")) {
    /* A site is no longer kept separate. The shared jars can't be ended. */
    const char *name = jar_name(c);
    if (g_str_has_prefix(name, "site:") || g_str_has_prefix(name, "private-site:")) retire_jar(name);
    JsonBuilder *b = event("jar-ended", -1);
    add_str(b, "jar", name);
    emit(b);
  } else if (!strcmp(cmd, "classified")) {
    resolve_check(int_of(c, "req", 0), str_of(c, "reason", ""));
  } else if (!strcmp(cmd, "protection-reset")) {
    /* no per-request cache in this host */
  } else if (!strcmp(cmd, "dialog-reply")) {
    int req = int_of(c, "req", 0);
    WebKitScriptDialog *d = g_hash_table_lookup(dialogs, GINT_TO_POINTER(req));
    if (d) {
      gboolean ok = bool_of(c, "ok", FALSE);
      WebKitScriptDialogType type = webkit_script_dialog_get_dialog_type(d);
      if (type == WEBKIT_SCRIPT_DIALOG_CONFIRM || type == WEBKIT_SCRIPT_DIALOG_BEFORE_UNLOAD_CONFIRM)
        webkit_script_dialog_confirm_set_confirmed(d, ok);
      else if (type == WEBKIT_SCRIPT_DIALOG_PROMPT)
        webkit_script_dialog_prompt_set_text(d, ok ? str_of(c, "text", "") : NULL);
      g_hash_table_steal(dialogs, GINT_TO_POINTER(req));
      webkit_script_dialog_close(d);
      webkit_script_dialog_unref(d);
    }
  } else if (!strcmp(cmd, "permission-reply")) {
    int req = int_of(c, "req", 0);
    MediaRequest *r = g_hash_table_lookup(media_requests, GINT_TO_POINTER(req));
    if (r) {
      if (bool_of(c, "allow", FALSE)) webkit_permission_request_allow(r->request);
      else webkit_permission_request_deny(r->request);
      g_hash_table_remove(media_requests, GINT_TO_POINTER(req));
    }
  } else if (!strcmp(cmd, "create")) {
    if (cookie_ops_inflight() > 0) {
      /* Let pending cookie writes land so the first request carries them. */
      g_timeout_add(20, retry_line, g_strdup(line));
    } else {
      int win_id = int_of(c, "win", -1);
      if (!g_hash_table_contains(wins, GINT_TO_POINTER(win_id))) {
        log_msg("create for unattached window");
      } else if (id < 0 || t) {
        /* Writing over a tab's entry would leave its view behind with
         * nothing to close it. */
        log_msg(id < 0 ? "create without a tab id" : "create for a tab id already in use");
      } else {
        t = g_new0(Tab, 1);
        t->id = id;
        t->win = win_id;
        t->jar = g_strdup(jar_name(c));
        t->zoom = 1;
        read_rect(c, t);
        t->visible = bool_of(c, "visible", TRUE);
        Jar *jar = get_jar(t->jar);
        WebKitUserContentManager *watcher = new_problem_watcher(id);
        t->view = WEBKIT_WEB_VIEW(g_object_new(WEBKIT_TYPE_WEB_VIEW, "web-context", jar->context,
                                               "user-content-manager", watcher, NULL));
        g_object_unref(watcher);
        g_hash_table_insert(tabs, GINT_TO_POINTER(id), t);
        wire_view(t);
        place_tab(t);
        const char *url = str_of(c, "url", NULL);
        if (url) webkit_web_view_load_uri(t->view, url);
        if (t->visible) focus_tab(t);
        emit(event("created", id));
      }
    }
  } else if (!t) {
    if (id >= 0) log_msg("unknown tab");
  } else if (!strcmp(cmd, "bounds")) {
    read_rect(c, t);
    apply_geometry(t);
  } else if (!strcmp(cmd, "show")) {
    read_rect(c, t);
    t->visible = TRUE;
    apply_geometry(t);
  } else if (!strcmp(cmd, "hide")) {
    t->visible = FALSE;
    if (focused_tab == id) focus_firefox(t->win);
    apply_geometry(t);
  } else if (!strcmp(cmd, "close")) {
    if (focused_tab == id) focus_firefox(t->win);
    /* "ask": let the page object first ("leave this page?"). It closes if
     * it doesn't, or the user agrees (the view's "close" signal). */
    if (bool_of(c, "ask", FALSE)) webkit_web_view_try_close(t->view);
    else destroy_tab(t, TRUE);
  } else if (!strcmp(cmd, "navigate")) {
    const char *url = str_of(c, "url", NULL);
    if (url) webkit_web_view_load_uri(t->view, url);
  } else if (!strcmp(cmd, "back")) {
    webkit_web_view_go_back(t->view);
  } else if (!strcmp(cmd, "forward")) {
    webkit_web_view_go_forward(t->view);
  } else if (!strcmp(cmd, "reload")) {
    if (bool_of(c, "skipCache", FALSE)) webkit_web_view_reload_bypass_cache(t->view);
    else webkit_web_view_reload(t->view);
  } else if (!strcmp(cmd, "stop")) {
    webkit_web_view_stop_loading(t->view);
  } else if (!strcmp(cmd, "zoom")) {
    /* The shell sends Chromium-style levels: factor = 1.2 ^ level. */
    t->zoom = pow(1.2, double_of(c, "level", 0));
    apply_zoom(t);
  } else if (!strcmp(cmd, "focus")) {
    focus_tab(t);
  } else if (!strcmp(cmd, "devtools")) {
    webkit_web_inspector_show(webkit_web_view_get_inspector(t->view));
  } else if (!strcmp(cmd, "eval")) {
    eval_in_view(t->view, id, int_of(c, "req", 0), str_of(c, "code", "null"));
  } else if (!strcmp(cmd, "find")) {
    WebKitFindController *fc = webkit_web_view_get_find_controller(t->view);
    const char *text = str_of(c, "text", "");
    gboolean forward = bool_of(c, "forward", TRUE);
    if (!*text) {
      webkit_find_controller_search_finish(fc);
    } else if (bool_of(c, "next", FALSE) && !g_strcmp0(text, webkit_find_controller_get_search_text(fc))) {
      g_object_set_data(G_OBJECT(fc), "hybrid-stepping", GINT_TO_POINTER(1));
      if (forward) webkit_find_controller_search_next(fc);
      else webkit_find_controller_search_previous(fc);
    } else {
      guint32 options = WEBKIT_FIND_OPTIONS_WRAP_AROUND;
      if (!bool_of(c, "matchCase", FALSE)) options |= WEBKIT_FIND_OPTIONS_CASE_INSENSITIVE;
      if (!forward) options |= WEBKIT_FIND_OPTIONS_BACKWARDS;
      g_object_set_data(G_OBJECT(fc), "hybrid-stepping", NULL);
      webkit_find_controller_search(fc, text, options, 1000);
    }
  } else if (!strcmp(cmd, "find-stop")) {
    webkit_find_controller_search_finish(webkit_web_view_get_find_controller(t->view));
  } else if (!strcmp(cmd, "print")) {
    print_to_pdf(t, str_of(c, "path", ""));
  } else {
    log_msg("unknown command");
  }
  g_object_unref(p);
}

static GString *inbuf;

static gboolean on_stdin(GIOChannel *ch, GIOCondition cond, gpointer u) {
  char buf[65536];
  gsize n = 0;
  GIOStatus st = g_io_channel_read_chars(ch, buf, sizeof buf, &n, NULL);
  if (n > 0) {
    g_string_append_len(inbuf, buf, n);
    char *nl;
    while ((nl = memchr(inbuf->str, '\n', inbuf->len))) {
      char *line = g_strndup(inbuf->str, nl - inbuf->str);
      g_string_erase(inbuf, 0, nl - inbuf->str + 1);
      if (*line) handle_line(line);
      g_free(line);
    }
  }
  if (st == G_IO_STATUS_EOF || (cond & (G_IO_HUP | G_IO_ERR))) {
    /* Firefox went away: shut down with it. */
    handle_line("{\"cmd\":\"quit\"}");
    return G_SOURCE_REMOVE;
  }
  return G_SOURCE_CONTINUE;
}

static int x_error(Display *d, XErrorEvent *e) { return 0; }

int main(int argc, char **argv) {
  /* Windowed embedding needs X11; under Wayland this runs on XWayland. */
  g_setenv("GDK_BACKEND", "x11", TRUE);
  const char *scale = getenv("HYBRID_SCALE");
  if (scale && atof(scale) >= 0.5 && atof(scale) <= 8) g_scale = atof(scale);
  if (g_scale >= 2 && !getenv("GDK_SCALE")) {
    char s[8];
    snprintf(s, sizeof s, "%d", (int)g_scale);
    g_setenv("GDK_SCALE", s, TRUE);
  }
  gtk_init(&argc, &argv);
  decide_sandbox();
  dpy = gdk_x11_get_default_xdisplay();
  XSetErrorHandler(x_error);
  wins = g_hash_table_new_full(g_direct_hash, g_direct_equal, NULL, g_free);
  tabs = g_hash_table_new(g_direct_hash, g_direct_equal);
  jars = g_hash_table_new(g_str_hash, g_str_equal);
  retired_jars = g_ptr_array_new();
  checks = g_hash_table_new_full(g_direct_hash, g_direct_equal, NULL, g_free);
  dialogs = g_hash_table_new(g_direct_hash, g_direct_equal);
  downloads = g_hash_table_new_full(g_direct_hash, g_direct_equal, NULL, g_object_unref);
  auths = g_hash_table_new_full(g_direct_hash, g_direct_equal, NULL, auth_wait_free);
  media_requests = g_hash_table_new_full(g_direct_hash, g_direct_equal, NULL, media_request_free);
  inbuf = g_string_new(NULL);

  GIOChannel *in = g_io_channel_unix_new(0);
  g_io_channel_set_encoding(in, NULL, NULL);
  g_io_channel_set_flags(in, G_IO_FLAG_NONBLOCK, NULL);
  g_io_add_watch(in, G_IO_IN | G_IO_HUP | G_IO_ERR, on_stdin, NULL);
  /* The safety-net poll. HYBRID_COOKIE_POLL_MS is for tests: a long
   * interval shows that changes arrive through the "changed" signal. */
  const char *poll_ms = getenv("HYBRID_COOKIE_POLL_MS");
  g_timeout_add(poll_ms ? MAX(50, atoi(poll_ms)) : 1000, poll_tick, NULL);
  g_timeout_add(30, poll_pointer, NULL);
  /* Tell the shell whether WebKit's sandbox is on. Asked of a context made
   * the way get_jar() makes them, so it is what tabs will get. */
  WebKitWebContext *probe = new_context();
  JsonBuilder *ready = event("ready", -1);
  add_bool(ready, "sandbox", webkit_web_context_get_sandbox_enabled(probe));
  g_object_unref(probe);
  char *version = g_strdup_printf("WebKitGTK %u.%u.%u", webkit_get_major_version(), webkit_get_minor_version(),
                                  webkit_get_micro_version());
  add_str(ready, "version", version);
  g_free(version);
  add_bool(ready, "persistent", FALSE);
  emit(ready);
  gtk_main();
  fflush(stdout);
  return 0;
}
