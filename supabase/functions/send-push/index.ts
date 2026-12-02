// OrbitX Mobile — send-push edge function (fnwr).
//
// POST https://fnwrvcrrihkucwomszzk.supabase.co/functions/v1/send-push
// Auth: verify_jwt = true. Caller must be a signed-in OrbitX user and
// passes its Supabase session JWT (Authorization: Bearer <jwt>).
//
// Purpose: the single server-side fan-out for OrbitX notifications.
// The app (or the Spaces builder) calls this after an event is created;
// the function (1) stores the notification row in `notifications` and
// (2) pushes to every Expo push token the recipient registered in
// `push_tokens` via the Expo Push API.
//
// Request body:
//   {
//     "type": "call_invite" | "dm" | "follow" | "space_live"
//           | "mention" | "reply" | "like" | "repost" | "info",
//     "recipient_id": "<uuid of the user to notify>",
//     "title": "…",               // push title (required unless notification_id given)
//     "body": "…",                // push body  (required unless notification_id given)
//     "data": { … },              // optional deep-link payload, stored on the row
//     "notification_id": "<uuid>" // optional: row already inserted by a
//                                 // SERVER-SIDE caller with the service_role
//                                 // key — the function then only sends the
//                                 // push. The mobile app must NOT pre-insert
//                                 // (RLS forbids inserting rows for other
//                                 // users); it calls WITHOUT notification_id
//                                 // and the function inserts the row.
//   }
//
// `data` payload shape (deep link — see src/lib/notifications.ts):
//   { kind: "call_invite", conversation_id, other_user_id, room, call_kind }
//   { kind: "dm",          conversation_id, other_user_id }
//   { kind: "follow",      follower_id }
//   { kind: "space_live",  space_id, host_id }
//   { kind: "mention"|"reply", post_id, author_id }
//   { kind: "like"|"repost", post_id, author_id }
//   { kind: "info" }
//
// Anti-spam: for dm / call_invite the caller must share a
// dm_conversation with the recipient; for follow the caller must
// actually follow the recipient (a row in `follows`); for like the
// caller must be in the post's liked_by and for repost the caller
// must have a repost/quote row for the post — in both cases the post
// (data.post_id) must be authored by the recipient. space_live /
// mention / reply / info are authenticated-caller only — the Spaces
// host notifies its own followers, and the host id is checked against
// the caller's id for space_live.
//
// Expo Push: messages go to https://exp.host/--/api/v2/push/send.
// Tokens that Expo reports as DeviceNotRegistered are deleted from
// push_tokens so dead devices stop being retried.
//
// NOTE: Android push delivery needs FCM credentials configured in the
// Expo project (EAS credentials). As of 2026-11-26 none exist — see
// src/lib/notifications.ts. Until FCM is set up, Expo accepts the
// ticket but cannot deliver to a real Android phone; the notification
// row + in-app centre still work.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";

const TYPES = new Set([
  "call_invite",
  "dm",
  "follow",
  "space_live",
  "mention",
  "reply",
  "like",
  "repost",
  "info",
]);

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

interface PushTokenRow {
  token: string;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return json(405, { ok: false, error: "POST only" });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceKey) {
    return json(500, { ok: false, error: "server_misconfigured" });
  }
  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // Caller identity comes from the verified JWT (verify_jwt = true on
  // this function, so the gateway already rejected bad tokens).
  const authHeader = req.headers.get("Authorization") ?? "";
  const jwt = authHeader.replace(/^Bearer\s+/i, "");
  const { data: callerData, error: callerError } = await admin.auth.getUser(jwt);
  const callerId = callerData?.user?.id ?? null;
  if (callerError || !callerId) {
    return json(401, { ok: false, error: "sign_in_required" });
  }

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return json(400, { ok: false, error: "invalid_json" });
  }

  const type = typeof body.type === "string" ? body.type : "";
  const recipientId = typeof body.recipient_id === "string" ? body.recipient_id : "";
  const notificationId =
    typeof body.notification_id === "string" ? body.notification_id : null;
  const data =
    body.data && typeof body.data === "object"
      ? (body.data as Record<string, unknown>)
      : {};

  if (!TYPES.has(type)) {
    return json(400, { ok: false, error: "unknown_type" });
  }
  if (!recipientId) {
    return json(400, { ok: false, error: "recipient_id_required" });
  }
  if (recipientId === callerId) {
    return json(400, { ok: false, error: "cannot_notify_self" });
  }

  // --- Anti-spam checks -------------------------------------------
  if (type === "dm" || type === "call_invite") {
    // Caller and recipient must share a DM conversation.
    const [a, b] = callerId < recipientId ? [callerId, recipientId] : [recipientId, callerId];
    const { data: conv, error } = await admin
      .from("dm_conversations")
      .select("id")
      .eq("user_a", a)
      .eq("user_b", b)
      .maybeSingle();
    if (error || !conv) {
      return json(403, { ok: false, error: "no_shared_conversation" });
    }
  } else if (type === "follow") {
    const { data: rel, error } = await admin
      .from("follows")
      .select("follower_id")
      .eq("follower_id", callerId)
      .eq("followee_id", recipientId)
      .maybeSingle();
    if (error || !rel) {
      return json(403, { ok: false, error: "not_following" });
    }
  } else if (type === "space_live") {
    // Only the host may announce their own space going live.
    const hostId = typeof data.host_id === "string" ? data.host_id : "";
    if (hostId && hostId !== callerId) {
      return json(403, { ok: false, error: "not_space_host" });
    }
  } else if (type === "like" || type === "repost") {
    // The caller must have actually liked / reposted (or quoted) a post
    // authored by the recipient — data.post_id names that post. This
    // stops like/repost notification spam the same way `follow` is
    // guarded by a real follows row.
    const postId = typeof data.post_id === "string" ? data.post_id : "";
    if (!postId) {
      return json(400, { ok: false, error: "post_id_required" });
    }
    const { data: post, error: postError } = await admin
      .from("social_messages")
      .select("id,user_id,liked_by")
      .eq("id", postId)
      .maybeSingle();
    if (postError || !post) {
      return json(404, { ok: false, error: "post_not_found" });
    }
    if (post.user_id !== recipientId) {
      return json(403, { ok: false, error: "not_post_author" });
    }
    if (type === "like") {
      const likedBy = Array.isArray(post.liked_by) ? (post.liked_by as string[]) : [];
      if (!likedBy.includes(callerId)) {
        return json(403, { ok: false, error: "not_liked" });
      }
    } else {
      const { data: share, error: shareError } = await admin
        .from("social_messages")
        .select("id")
        .eq("user_id", callerId)
        .or(`repost_of.eq.${postId},quoted_post_id.eq.${postId}`)
        .limit(1)
        .maybeSingle();
      if (shareError || !share) {
        return json(403, { ok: false, error: "not_reposted" });
      }
    }
  }

  // --- Notification row -------------------------------------------
  let row: {
    id: string;
    title: string | null;
    message: string | null;
    type: string;
    data: Record<string, unknown>;
  } | null = null;

  if (notificationId) {
    const { data: existing, error } = await admin
      .from("notifications")
      .select("id,title,message,type,data")
      .eq("id", notificationId)
      .eq("user_id", recipientId)
      .maybeSingle();
    if (error || !existing) {
      return json(404, { ok: false, error: "notification_not_found" });
    }
    row = existing as typeof row;
  } else {
    const title = typeof body.title === "string" ? body.title.trim() : "";
    const message = typeof body.body === "string" ? body.body.trim() : "";
    if (!title || !message) {
      return json(400, { ok: false, error: "title_and_body_required" });
    }
    const { data: inserted, error } = await admin
      .from("notifications")
      .insert({
        user_id: recipientId,
        type,
        title,
        message,
        data: { ...data, kind: data.kind ?? type },
      })
      .select("id,title,message,type,data")
      .single();
    if (error || !inserted) {
      return json(500, { ok: false, error: "notification_insert_failed", detail: error?.message });
    }
    row = inserted as typeof row;
  }

  if (!row) {
    return json(500, { ok: false, error: "notification_unavailable" });
  }

  // --- Push fan-out -------------------------------------------------
  const { data: tokenRows, error: tokenError } = await admin
    .from("push_tokens")
    .select("token")
    .eq("user_id", recipientId);
  if (tokenError) {
    return json(500, { ok: false, error: "push_token_lookup_failed" });
  }
  const tokens = ((tokenRows ?? []) as PushTokenRow[])
    .map((r) => r.token)
    .filter((t) => typeof t === "string" && t.startsWith("ExponentPushToken["));

  // Row is stored even when the recipient has no device registered —
  // the in-app centre still shows it.
  if (tokens.length === 0) {
    return json(200, { ok: true, notification_id: row.id, pushed: 0, reason: "no_push_tokens" });
  }

  const isCall = type === "call_invite";
  const messages = tokens.map((to) => ({
    to,
    title: row!.title ?? "OrbitX",
    body: row!.message ?? "",
    data: { ...row!.data, notification_id: row!.id, type: row!.type },
    sound: "default",
    priority: isCall ? "high" : "default",
    // Android: calls get their own channel so they can be loud.
    channelId: isCall ? "calls" : "default",
  }));

  let expoRes: Response;
  try {
    expoRes = await fetch(EXPO_PUSH_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(messages),
    });
  } catch (e) {
    return json(200, {
      ok: true,
      notification_id: row.id,
      pushed: 0,
      reason: "expo_unreachable",
      detail: String(e),
    });
  }

  const expoBody = (await expoRes.json().catch(() => ({}))) as {
    data?: Array<{ status: string; message?: string; details?: { error?: string } }>;
    errors?: unknown;
  };
  const tickets = Array.isArray(expoBody.data) ? expoBody.data : [];
  let pushed = 0;
  const deadTokens: string[] = [];
  tickets.forEach((t, i) => {
    if (t.status === "ok") {
      pushed += 1;
    } else if (t.details?.error === "DeviceNotRegistered") {
      deadTokens.push(tokens[i]);
    }
  });
  // Prune dead tokens so they are not retried forever.
  if (deadTokens.length > 0) {
    await admin.from("push_tokens").delete().in("token", deadTokens);
  }

  return json(200, {
    ok: true,
    notification_id: row.id,
    pushed,
    tickets: tickets.length,
    pruned_dead_tokens: deadTokens.length,
    expo_errors: expoBody.errors ?? null,
  });
});
