// Helpers puros usados pelas Edge Functions de WhatsApp.
// Não importa Deno nem Supabase: pode ser testado com Vitest.

export type WhatsAppStatus = "disconnected" | "connecting" | "connected";

export type QrPayload = {
  base64: string | null;
  code: string | null;
  pairingCode: string | null;
};

const INSTANCE_PATTERN = /^condo_([0-9a-f]{32})$/i;

export function instanceNameFor(condominiumId: string): string {
  return `condo_${condominiumId.replace(/-/g, "").toLowerCase()}`;
}

export function condominiumIdFromInstance(instanceName: string): string | null {
  const match = INSTANCE_PATTERN.exec(instanceName.trim().toLowerCase());
  if (!match) return null;
  const hex = match[1];
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

function asString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Aceita os formatos já vistos na Evolution: topo, `qrcode`, `data.qrcode` e `response`. */
export function extractQrCode(payload: unknown): QrPayload | null {
  if (!payload || typeof payload !== "object") return null;
  const root = payload as Record<string, unknown>;
  const candidates: Record<string, unknown>[] = [root];

  for (const key of ["qrcode", "qrCode", "data", "response"]) {
    const nested = root[key];
    if (nested && typeof nested === "object") {
      candidates.push(nested as Record<string, unknown>);
    }
  }

  const data = root.data;
  if (data && typeof data === "object") {
    for (const key of ["qrcode", "qrCode", "response"]) {
      const nested = (data as Record<string, unknown>)[key];
      if (nested && typeof nested === "object") {
        candidates.push(nested as Record<string, unknown>);
      }
    }
  }

  let base64: string | null = null;
  let code: string | null = null;
  let pairingCode: string | null = null;

  for (const candidate of candidates) {
    base64 ??=
      asString(candidate.base64) ??
      asString(candidate.qrcodeBase64) ??
      asString(candidate.base64Qrcode);
    code ??= asString(candidate.code) ?? asString(candidate.qr);
    pairingCode ??=
      asString(candidate.pairingCode) ?? asString(candidate.pairing_code);
  }

  if (!base64 && !code && !pairingCode) return null;
  return { base64, code, pairingCode };
}

export function normalizeEventName(event: unknown): string {
  if (typeof event !== "string") return "";
  return event.replace(/[.\-\s]/g, "_").toUpperCase();
}

export function mapConnectionState(state: unknown): WhatsAppStatus {
  const value = typeof state === "string" ? state.trim().toLowerCase() : "";
  if (value === "open" || value === "connected") return "connected";
  if (
    value === "connecting" ||
    value === "connect" ||
    value === "qr" ||
    value === "pairing"
  ) {
    return "connecting";
  }
  return "disconnected";
}

/** Normaliza número brasileiro para o formato usado pela Evolution (só dígitos, com 55). */
export function normalizePhoneNumber(value: unknown): string | null {
  const text = typeof value === "string" ? value.trim() : "";
  const raw = text.replace(/\D/g, "");
  // Com "+" o usuário está informando DDI; só aceitamos Brasil.
  if (text.startsWith("+") && !raw.startsWith("55")) return null;
  if (raw.length === 10 || raw.length === 11) return `55${raw}`;
  if (raw.length === 12 || raw.length === 13) {
    return raw.startsWith("55") ? raw : null;
  }
  return null;
}

export function evolutionErrorMessage(payload: unknown, fallback: string): string {
  if (payload && typeof payload === "object") {
    const root = payload as Record<string, unknown>;
    const response = root.response;
    if (response && typeof response === "object") {
      const inner = response as Record<string, unknown>;
      if (Array.isArray(inner.message)) {
        const first = inner.message.find((item) => typeof item === "string");
        if (typeof first === "string" && first.trim()) return first;
      }
      const message = asString(inner.message);
      if (message) return message;
    }
    const message = asString(root.message);
    if (message) return message;
  }
  return fallback;
}

/** Comparação de segredo em tempo constante (tamanhos diferentes já falham). */
export function constantTimeEquals(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let index = 0; index < left.length; index += 1) {
    diff |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return diff === 0;
}
