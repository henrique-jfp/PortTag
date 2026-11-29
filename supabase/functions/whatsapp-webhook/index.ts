import { createClient } from "jsr:@supabase/supabase-js@2";
import {
  condominiumIdFromInstance,
  constantTimeEquals,
  evolutionErrorMessage,
  extractQrCode,
  mapConnectionState,
  normalizeEventName,
} from "../_shared/whatsapp.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-webhook-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const responseHeaders = { ...corsHeaders, "Content-Type": "application/json" };

function respond(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: responseHeaders,
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return respond({ error: "Método não permitido." }, 405);
  }

  const expectedSecret = Deno.env.get("WHATSAPP_WEBHOOK_SECRET");
  const suppliedSecret = req.headers.get("x-webhook-secret") ?? "";
  if (!expectedSecret || !constantTimeEquals(suppliedSecret, expectedSecret)) {
    return respond({ error: "Não autorizado." }, 401);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceRoleKey) {
    return respond({ error: "Configuração do servidor incompleta." }, 500);
  }

  let eventBody: Record<string, unknown>;
  try {
    const parsed = await req.json();
    if (!parsed || typeof parsed !== "object") {
      return respond({ error: "JSON inválido." }, 400);
    }
    eventBody = parsed as Record<string, unknown>;
  } catch {
    return respond({ error: "JSON inválido." }, 400);
  }

  const condominiumId = condominiumIdFromInstance(String(eventBody.instance ?? ""));
  if (!condominiumId) {
    // Evento de outra instância: responde 200 para a Evolution não ficar reenviando.
    return respond({ ignored: true, reason: "instance-not-managed" });
  }

  const event = normalizeEventName(eventBody.event);
  if (event !== "QRCODE_UPDATED" && event !== "CONNECTION_UPDATE") {
    return respond({ ignored: true, reason: "event-not-tracked" });
  }

  const adminClient = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const { data: existing } = await adminClient
    .from("condominium_whatsapp_instances")
    .select("status")
    .eq("condominium_id", condominiumId)
    .maybeSingle();

  const data =
    eventBody.data && typeof eventBody.data === "object"
      ? (eventBody.data as Record<string, unknown>)
      : {};
  const patch: Record<string, unknown> = {
    condominium_id: condominiumId,
    instance_name: String(eventBody.instance),
    updated_at: new Date().toISOString(),
  };

  if (event === "QRCODE_UPDATED") {
    // Vale para `data.qrcode.base64`, `data.base64` e formatos antigos.
    const qr = extractQrCode(eventBody);
    const qrValue = qr?.base64 ?? qr?.code ?? qr?.pairingCode ?? null;
    if (!qrValue) {
      return respond({ ignored: true, reason: "empty-qr" });
    }
    if (existing?.status !== "connected") {
      patch.status = "connecting";
    }
    patch.qr_code = qrValue;
  } else {
    const status = mapConnectionState(data.state ?? data.status);
    patch.status = status;
    if (status !== "connecting") {
      patch.qr_code = null;
    }
  }

  const { error } = await adminClient
    .from("condominium_whatsapp_instances")
    .upsert(patch, { onConflict: "condominium_id" });

  if (error) {
    console.error("Erro ao registrar evento da Evolution:", error.message);
    return respond({ error: evolutionErrorMessage({ message: error.message }, error.message) }, 500);
  }

  return respond({ ok: true, event, status: patch.status ?? existing?.status ?? null });
});
