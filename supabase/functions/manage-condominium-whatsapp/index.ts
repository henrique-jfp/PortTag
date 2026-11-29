import { createClient } from "jsr:@supabase/supabase-js@2";
import {
  evolutionErrorMessage,
  extractQrCode,
  instanceNameFor,
  mapConnectionState,
  normalizePhoneNumber,
  type QrPayload,
} from "../_shared/whatsapp.ts";

type ManageWhatsappRequest = {
  action: "status" | "connect" | "disconnect" | "test-message";
  condominiumId: string;
  phoneNumber?: string;
  message?: string;
};

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const responseHeaders = { ...corsHeaders, "Content-Type": "application/json" };

// A criação pode levar ~30 s na Evolution; as demais chamadas são rápidas.
const CREATE_TIMEOUT_MS = 50_000;
const REQUEST_TIMEOUT_MS = 15_000;
// Enquanto o QR é gerado, o estado pode oscilar entre close e connecting.
const CONNECTING_GRACE_MS = 5 * 60_000;

const EVOLUTION_API_URL = Deno.env.get("EVOLUTION_API_URL");
const EVOLUTION_API_KEY = Deno.env.get("EVOLUTION_API_KEY");
const WEBHOOK_SECRET = Deno.env.get("WHATSAPP_WEBHOOK_SECRET");

function respond(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: responseHeaders,
  });
}

function configurationError() {
  return respond(
    {
      error:
        "Configure EVOLUTION_API_URL, EVOLUTION_API_KEY e WHATSAPP_WEBHOOK_SECRET nos segredos do Supabase.",
    },
    500,
  );
}

async function evolutionFetch(
  path: string,
  init: RequestInit = {},
  timeoutMs = REQUEST_TIMEOUT_MS,
) {
  return await fetch(`${EVOLUTION_API_URL}${path}`, {
    ...init,
    headers: {
      apikey: EVOLUTION_API_KEY ?? "",
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    const body = await response.json();
    return body && typeof body === "object"
      ? (body as Record<string, unknown>)
      : {};
  } catch {
    // Resposta HTML/vazia de proxy ou gateway.
    return {};
  }
}

function qrValue(qr: QrPayload | null) {
  if (!qr) return null;
  return qr.base64 ?? qr.code ?? qr.pairingCode ?? null;
}

/** Código de pareamento é curto; imagem/base64 é longo ou vem com prefixo data:. */
function looksLikePairingCode(value: string | null): boolean {
  if (!value) return false;
  return value.length <= 20 && !value.startsWith("data:") && !value.includes("@");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return respond({ error: "Método não permitido." }, 405);
  }

  if (!EVOLUTION_API_URL || !EVOLUTION_API_KEY || !WEBHOOK_SECRET) {
    return configurationError();
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const authHeader = req.headers.get("Authorization");

  if (!supabaseUrl || !supabaseServiceKey || !authHeader) {
    return respond({ error: "Configuração do servidor incompleta." }, 500);
  }

  const token = authHeader.replace(/^Bearer\s+/i, "");
  const adminClient = createClient(supabaseUrl, supabaseServiceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const {
    data: { user },
    error: authError,
  } = await adminClient.auth.getUser(token);

  if (authError || !user) {
    return respond({ error: "Faça login para continuar." }, 401);
  }

  let body: ManageWhatsappRequest;
  try {
    body = (await req.json()) as ManageWhatsappRequest;
  } catch {
    return respond({ error: "JSON inválido." }, 400);
  }

  const { action, condominiumId, phoneNumber, message } = body;
  if (!condominiumId) {
    return respond({ error: "Condomínio não informado." }, 400);
  }

  const { data: profile } = await adminClient
    .from("profiles")
    .select("is_super_admin")
    .eq("id", user.id)
    .maybeSingle();

  let hasAccess = !!profile?.is_super_admin;
  if (!hasAccess) {
    const { data: membership } = await adminClient
      .from("condominium_users")
      .select("id")
      .eq("user_id", user.id)
      .eq("condominium_id", condominiumId)
      .eq("role", "admin")
      .eq("status", "active")
      .maybeSingle();

    hasAccess = !!membership;
  }

  if (!hasAccess) {
    return respond(
      { error: "Você não tem permissão para gerenciar o WhatsApp deste condomínio." },
      403,
    );
  }

  const instance = instanceNameFor(condominiumId);
  const encodedInstance = encodeURIComponent(instance);

  async function upsertInstance(values: Record<string, unknown>) {
    const { error } = await adminClient
      .from("condominium_whatsapp_instances")
      .upsert({
        condominium_id: condominiumId,
        instance_name: instance,
        updated_at: new Date().toISOString(),
        ...values,
      });
    if (error) {
      console.error("Erro ao salvar instância no banco:", error.message);
    }
  }

  async function readStoredInstance() {
    const { data } = await adminClient
      .from("condominium_whatsapp_instances")
      .select("status, qr_code, phone_number, updated_at")
      .eq("condominium_id", condominiumId)
      .maybeSingle();
    return data as
      | {
          status: string | null;
          qr_code: string | null;
          phone_number: string | null;
          updated_at: string | null;
        }
      | null;
  }

  async function configureWebhook(): Promise<boolean> {
    const webhookUrl = `${supabaseUrl}/functions/v1/whatsapp-webhook`;
    const webhookRes = await evolutionFetch(
      `/webhook/set/${encodedInstance}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          webhook: {
            enabled: true,
            url: webhookUrl,
            events: ["QRCODE_UPDATED", "CONNECTION_UPDATE"],
            // Versões antigas leem byEvents/base64; as novas aceitam os dois nomes.
            byEvents: false,
            webhookByEvents: false,
            base64: false,
            webhookBase64: false,
            headers: { "x-webhook-secret": WEBHOOK_SECRET },
          },
        }),
      },
    );

    if (!webhookRes.ok) {
      const message = evolutionErrorMessage(
        await readJson(webhookRes),
        `Erro HTTP ${webhookRes.status} ao configurar webhook`,
      );
      console.error("Falha ao configurar webhook da Evolution:", message);
      return false;
    }
    return true;
  }

  try {
    if (action === "status") {
      const stateRes = await evolutionFetch(
        `/instance/connectionState/${encodedInstance}`,
      );

      if (stateRes.status === 404) {
        await upsertInstance({
          status: "disconnected",
          phone_number: null,
          qr_code: null,
        });
        return respond({
          status: "disconnected",
          configured: false,
          instance,
          qrCode: null,
          pairingCode: null,
        });
      }

      if (!stateRes.ok) {
        const message = evolutionErrorMessage(
          await readJson(stateRes),
          `Erro HTTP ${stateRes.status} ao consultar a Evolution API`,
        );
        return respond({ error: message }, 502);
      }

      const stateData = await readJson(stateRes);
      const stateInstance = stateData.instance;
      const state =
        stateInstance && typeof stateInstance === "object"
          ? (stateInstance as Record<string, unknown>).state
          : stateData.state;
      let currentStatus = mapConnectionState(state);

      const stored = await readStoredInstance();
      const updatedAt = stored?.updated_at
        ? Date.parse(stored.updated_at)
        : 0;
      const connectingIsFresh =
        Date.now() - updatedAt < CONNECTING_GRACE_MS;

      // A Evolution reporta "close" nos primeiros segundos, antes do Baileys
      // emitir QRCODE_UPDATED. Não apague o estado "connecting" nessa janela.
      if (
        currentStatus === "disconnected" &&
        stored?.status === "connecting" &&
        connectingIsFresh
      ) {
        currentStatus = "connecting";
      }

      await upsertInstance({
        status: currentStatus,
        ...(currentStatus === "connected" ? { qr_code: null } : {}),
      });

      const storedQr =
        currentStatus === "connected" ? null : stored?.qr_code ?? null;
      const isPairing = looksLikePairingCode(storedQr);

      return respond({
        status: currentStatus,
        configured: true,
        instance,
        qrCode: isPairing ? null : storedQr,
        pairingCode: isPairing ? storedQr : null,
      });
    }

    if (action === "connect") {
      // Com número do chip, a Evolution usa código de pareamento em vez de QR.
      // Sem número, seguimos com QR quando o servidor conseguir gerá-lo.
      const chipPhone = normalizePhoneNumber(phoneNumber);
      if (phoneNumber?.trim() && !chipPhone) {
        return respond(
          {
            error:
              "Número do chip inválido. Informe o DDD e o número, com ou sem DDI 55.",
          },
          400,
        );
      }

      let qrFromCreate: QrPayload | null = null;
      let stateRes = await evolutionFetch(
        `/instance/connectionState/${encodedInstance}`,
      );

      if (stateRes.status === 404) {
        const createRes = await evolutionFetch(
          "/instance/create",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              instanceName: instance,
              qrcode: true,
              integration: "WHATSAPP-BAILEYS",
            }),
          },
          CREATE_TIMEOUT_MS,
        );

        if (!createRes.ok) {
          const message = evolutionErrorMessage(
            await readJson(createRes),
            `Erro HTTP ${createRes.status} ao criar a instância`,
          );
          if (!/already exists|já existe|conflict/i.test(message)) {
            return respond({ error: message }, 502);
          }
        } else {
          qrFromCreate = extractQrCode(await readJson(createRes));
        }

        stateRes = await evolutionFetch(
          `/instance/connectionState/${encodedInstance}`,
        );
        if (stateRes.status === 404) {
          return respond(
            {
              error:
                "A Evolution não criou a instância. Verifique os logs do servidor Evolution.",
            },
            502,
          );
        }
      }

      if (!stateRes.ok) {
        const message = evolutionErrorMessage(
          await readJson(stateRes),
          `Erro HTTP ${stateRes.status} ao consultar a Evolution API`,
        );
        return respond({ error: message }, 502);
      }

      const webhookConfigured = await configureWebhook();

      const connectPath = chipPhone
        ? `/instance/connect/${encodedInstance}?number=${encodeURIComponent(chipPhone)}`
        : `/instance/connect/${encodedInstance}`;
      const connectRes = await evolutionFetch(connectPath);
      if (!connectRes.ok) {
        const message = evolutionErrorMessage(
          await readJson(connectRes),
          `Erro HTTP ${connectRes.status} ao solicitar o QR Code`,
        );
        return respond({ error: message }, 502);
      }

      const connectData = await readJson(connectRes);
      const qr = extractQrCode(connectData) ?? qrFromCreate;
      await upsertInstance({
        status: "connecting",
        qr_code: qrValue(qr),
        ...(chipPhone ? { phone_number: chipPhone } : {}),
      });

      return respond({
        status: "connecting",
        instance,
        qrCode: qr?.base64 ?? null,
        pairingCode: qr?.pairingCode ?? null,
        webhookConfigured,
        message: qr
          ? null
          : "A Evolution está gerando o QR Code. A tela atualiza automaticamente quando ele fica pronto.",
      });
    }

    if (action === "disconnect") {
      const logoutRes = await evolutionFetch(
        `/instance/logout/${encodedInstance}`,
        { method: "DELETE" },
      );
      if (!logoutRes.ok && logoutRes.status !== 404) {
        const message = evolutionErrorMessage(
          await readJson(logoutRes),
          `Erro HTTP ${logoutRes.status} ao desconectar`,
        );
        return respond({ error: message }, 502);
      }

      await upsertInstance({
        status: "disconnected",
        phone_number: null,
        qr_code: null,
      });

      return respond({ status: "disconnected", instance });
    }

    if (action === "test-message") {
      if (!phoneNumber) {
        return respond({ error: "Informe o número de telefone de destino." }, 400);
      }

      const digits = phoneNumber.replace(/\D/g, "");
      const cleanNumber = digits.startsWith("55") ? digits : `55${digits}`;
      const textToSend =
        message ||
        "🎉 Teste do Encomendaí! O WhatsApp da portaria foi configurado e conectado com sucesso.";

      const sendRes = await evolutionFetch(
        `/message/sendText/${encodedInstance}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            number: cleanNumber,
            text: textToSend,
            delay: 1000,
            linkPreview: false,
          }),
        },
      );

      if (!sendRes.ok) {
        const errorMessage = evolutionErrorMessage(
          await readJson(sendRes),
          "Não foi possível enviar a mensagem de teste. Verifique se o WhatsApp está conectado.",
        );
        return respond({ error: errorMessage }, 400);
      }

      const sendData = await readJson(sendRes);
      return respond({
        success: true,
        messageId:
          sendData.key && typeof sendData.key === "object"
            ? (sendData.key as Record<string, unknown>).id ?? null
            : null,
      });
    }

    return respond({ error: "Ação não reconhecida." }, 400);
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "Falha na comunicação com a Evolution API.";
    console.error("Exceção na Edge Function de WhatsApp:", message);
    return respond({ error: message }, 500);
  }
});
