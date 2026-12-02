import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { requireUser } from "../_shared/require_user.ts";
const LIVEKIT_URL = Deno.env.get("LIVEKIT_URL");
const LIVEKIT_API_KEY = Deno.env.get("LIVEKIT_API_KEY");
const LIVEKIT_API_SECRET = Deno.env.get("LIVEKIT_API_SECRET");
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") || "";
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";

// Resolve a human display name for call tiles: profiles.display_name,
// falling back to profiles.username. Fail-soft — token minting must
// never break because a profile lookup hiccuped.
async function lookupProfileName(userId: string, req: Request): Promise<string> {
  try {
    if (!SUPABASE_URL || !userId) return "";
    const key = SUPABASE_SERVICE_ROLE_KEY || SUPABASE_ANON_KEY;
    if (!key) return "";
    const client = createClient(SUPABASE_URL, key, {
      auth: { persistSession: false },
      global: SUPABASE_SERVICE_ROLE_KEY
        ? undefined
        : { headers: { Authorization: req.headers.get("Authorization") || "" } },
    });
    const { data, error } = await client
      .from("profiles")
      .select("display_name, username")
      .eq("user_id", userId)
      .maybeSingle();
    if (error || !data) return "";
    const display = typeof data.display_name === "string" ? data.display_name.trim() : "";
    const username = typeof data.username === "string" ? data.username.trim() : "";
    return display || username;
  } catch {
    return "";
  }
}
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS"
};
// Base64url encode (no padding)
function b64url(data) {
  let b = "";
  for (const byte of data)b += String.fromCharCode(byte);
  return btoa(b).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlStr(str) {
  return btoa(str).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function createLiveKitToken(identity, roomName, name) {
  const header = b64urlStr(JSON.stringify({
    alg: "HS256",
    typ: "JWT"
  }));
  const now = Math.floor(Date.now() / 1000);
  const payload = b64urlStr(JSON.stringify({
    sub: identity,
    iss: LIVEKIT_API_KEY,
    nbf: now,
    exp: now + 3600,
    name: name || identity,
    video: {
      room: roomName,
      roomJoin: true,
      canPublish: true,
      canPublishData: true,
      canSubscribe: true
    }
  }));
  const signingInput = new TextEncoder().encode(`${header}.${payload}`);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(LIVEKIT_API_SECRET), {
    name: "HMAC",
    hash: "SHA-256"
  }, false, [
    "sign"
  ]);
  const sig = await crypto.subtle.sign("HMAC", key, signingInput);
  const signature = b64url(new Uint8Array(sig));
  return `${header}.${payload}.${signature}`;
}
Deno.serve(async (req)=>{
  if (req.method === "OPTIONS") {
    return new Response("ok", {
      headers: CORS
    });
  }
  try {
    const user = await requireUser(req);
    if (!user) {
      return new Response(JSON.stringify({ success: false, error: "sign_in_required" }), {
        status: 401,
        headers: { "Content-Type": "application/json", ...CORS },
      });
    }
    const body = await req.json();
    const requested = typeof body.identity === "string" ? body.identity.trim()
      : typeof body.userId === "string" ? body.userId.trim() : "";
    const identity = (requested === user.id || requested.startsWith(`${user.id}:`))
      ? requested.slice(0, 128)
      : user.id;
    const roomName = String(body.roomName || body.room_name || body.room || "").slice(0, 128);
    const bodyName = typeof body.name === "string" ? body.name.trim() : "";
    const profileName = bodyName ? "" : await lookupProfileName(user.id, req);
    const name = String(bodyName || profileName || body.username || user.email || identity).slice(0, 64);
    if (!roomName) {
      throw new Error("roomName is required");
    }
    if (!LIVEKIT_API_KEY || !LIVEKIT_API_SECRET || !LIVEKIT_URL) {
      throw new Error("LiveKit environment variables not configured");
    }
    const token = await createLiveKitToken(identity, roomName, name);
    return new Response(JSON.stringify({
      success: true,
      token,
      url: LIVEKIT_URL,
      roomName,
      identity,
      timestamp: new Date().toISOString()
    }), {
      headers: {
        "Content-Type": "application/json",
        ...CORS
      }
    });
  } catch (error) {
    return new Response(JSON.stringify({
      success: false,
      error: error instanceof Error ? error.message : "Unknown error"
    }), {
      status: 400,
      headers: {
        "Content-Type": "application/json",
        ...CORS
      }
    });
  }
});
