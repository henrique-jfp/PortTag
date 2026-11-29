import { useEffect, useState } from "react";
import { RefreshCw, Wifi, WifiOff, QrCode, Send, AlertTriangle } from "lucide-react";
import { supabase } from "../lib/supabase";

type WhatsAppStatus = "disconnected" | "connecting" | "connected";

type InstanceInfo = {
  status: WhatsAppStatus;
  configured: boolean;
  instance: string;
  qrCode?: string | null;
  pairingCode?: string | null;
  message?: string | null;
  webhookConfigured?: boolean;
};

/** Extrai a mensagem que a Edge Function devolveu, inclusive em respostas 4xx/5xx. */
async function readFunctionError(error: unknown, data: unknown): Promise<string> {
  const body = data as { error?: unknown } | null;
  if (typeof body?.error === "string" && body.error.trim()) return body.error;

  const context = (error as { context?: unknown } | null)?.context;
  if (context && typeof (context as Response).clone === "function") {
    try {
      const parsed = (await (context as Response).clone().json()) as {
        error?: unknown;
      };
      if (typeof parsed?.error === "string" && parsed.error.trim()) {
        return parsed.error;
      }
    } catch {
      // Corpo não é JSON: usa a mensagem do SDK.
    }
  }

  return error instanceof Error ? error.message : "Falha ao consultar o servidor.";
}

export function WhatsAppSettings({
  condominiumId,
}: {
  condominiumId: string;
}) {
  const [loading, setLoading] = useState(true);
  const [info, setInfo] = useState<InstanceInfo | null>(null);
  const [qrCode, setQrCode] = useState<string | null>(null);
  const [pairingCode, setPairingCode] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [notice, setNotice] = useState("");
  const [chipPhone, setChipPhone] = useState("");
  const [testPhone, setTestPhone] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [sending, setSending] = useState(false);
  const [polling, setPolling] = useState(false);

  async function fetchStatus() {
    setError("");
    setLoading(true);
    try {
      const { data, error: fnErr } = await supabase.functions.invoke(
        "manage-condominium-whatsapp",
        { body: { action: "status", condominiumId } },
      );
      if (fnErr) {
        setError(await readFunctionError(fnErr, data));
        return;
      }
      const result = data as InstanceInfo;
      setInfo(result);
      if (result.status === "connected") {
        setQrCode(null);
        setPairingCode(null);
        setNotice("");
        setPolling(false);
      } else if (result.status === "connecting") {
        // O QR pode ter chegado pelo webhook depois do clique em conectar.
        if (result.qrCode) setQrCode(result.qrCode);
        if (result.pairingCode) setPairingCode(result.pairingCode);
        setPolling(true);
      } else {
        setQrCode(null);
        setPairingCode(null);
        setPolling(false);
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Falha ao consultar status.",
      );
    } finally {
      setLoading(false);
    }
  }

  async function connect() {
    setError("");
    setSuccess("");
    setNotice("");
    setConnecting(true);
    try {
      const { data, error: fnErr } = await supabase.functions.invoke(
        "manage-condominium-whatsapp",
        {
          body: {
            action: "connect",
            condominiumId,
            phoneNumber: chipPhone || undefined,
          },
        },
      );
      if (fnErr) {
        setError(await readFunctionError(fnErr, data));
        return;
      }
      const result = data as InstanceInfo;
      setInfo(result);
      setQrCode(result.qrCode ?? null);
      setPairingCode(result.pairingCode ?? null);
      setNotice(result.message ?? "");
      if (result.webhookConfigured === false) {
        setNotice(
          "Não foi possível configurar o webhook da Evolution; o QR pode não aparecer. Verifique os logs da Evolution API.",
        );
      }
      // Mesmo sem QR na resposta, o webhook pode entregá-lo nos segundos seguintes.
      setPolling(true);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Falha ao conectar.",
      );
    } finally {
      setConnecting(false);
    }
  }

  async function disconnect() {
    if (!confirm("Desconectar o WhatsApp da portaria? O envio automático será desativado.")) return;
    setError("");
    setSuccess("");
    setNotice("");
    try {
      const { data, error: fnErr } = await supabase.functions.invoke(
        "manage-condominium-whatsapp",
        { body: { action: "disconnect", condominiumId } },
      );
      if (fnErr) {
        setError(await readFunctionError(fnErr, data));
        return;
      }
      setInfo(data as InstanceInfo);
      setQrCode(null);
      setPairingCode(null);
      setPolling(false);
      setSuccess("WhatsApp desconectado.");
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Falha ao desconectar.",
      );
    }
  }

  async function sendTest() {
    if (!testPhone.trim()) {
      setError("Digite um número para o teste.");
      return;
    }
    setError("");
    setSuccess("");
    setSending(true);
    try {
      const { data, error: fnErr } = await supabase.functions.invoke(
        "manage-condominium-whatsapp",
        {
          body: {
            action: "test-message",
            condominiumId,
            phoneNumber: testPhone,
          },
        },
      );
      if (fnErr) {
        setError(await readFunctionError(fnErr, data));
        return;
      }
      if ((data as { success: boolean })?.success) {
        setSuccess("Mensagem de teste enviada com sucesso!");
        setTestPhone("");
      } else {
        setError((data as { error?: string })?.error || "Falha no envio.");
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Falha ao enviar teste.",
      );
    } finally {
      setSending(false);
    }
  }

  useEffect(() => {
    void fetchStatus();
  }, [condominiumId]);

  // Polling durante a geração do QR Code.
  useEffect(() => {
    if (!polling) return;
    const interval = setInterval(() => {
      void fetchStatus();
    }, 5000);
    return () => clearInterval(interval);
  }, [polling, condominiumId]);

  const status = info?.status ?? "disconnected";

  return (
    <div className="manager-whatsapp-settings">
      <div className="manager-whatsapp-header">
        <h3>WhatsApp da Portaria</h3>
        <button
          type="button"
          className="text-button"
          onClick={() => void fetchStatus()}
          disabled={loading}
          title="Atualizar status"
        >
          <RefreshCw size={16} className={loading ? "spin" : ""} />
        </button>
      </div>

      {error && <p className="porter-error">{error}</p>}
      {success && <p className="porter-success">{success}</p>}
      {notice && status === "connecting" && (
        <p className="manager-whatsapp-hint">{notice}</p>
      )}

      <div className="manager-whatsapp-status">
        {status === "connected" ? (
          <>
            <span className="manager-whatsapp-badge manager-whatsapp-connected">
              <Wifi size={14} /> Conectado
            </span>
            <p>
              Os avisos de encomenda serão enviados <strong>automaticamente</strong> pelo WhatsApp.
              Se a conexão cair, o porteiro poderá enviar manualmente.
            </p>
          </>
        ) : status === "connecting" ? (
          <>
            <span className="manager-whatsapp-badge manager-whatsapp-connecting">
              <QrCode size={14} /> Aguardando conexão...
            </span>
            <p>
              Escaneie o QR Code abaixo ou informe o código de pareamento no
              WhatsApp do celular da portaria.
            </p>
          </>
        ) : (
          <>
            <span className="manager-whatsapp-badge manager-whatsapp-disconnected">
              <WifiOff size={14} /> Desconectado
            </span>
            <p>
              O WhatsApp automático não está configurado. Os porteiros precisam enviar
              os avisos manualmente pelo link <code>wa.me</code>.
            </p>
          </>
        )}
      </div>

      {qrCode && (
        <div className="manager-whatsapp-qr">
          <img
            src={qrCode.startsWith("data:") ? qrCode : `data:image/png;base64,${qrCode}`}
            alt="QR Code para conectar o WhatsApp"
          />
          <small>Abra o WhatsApp → Aparelhos conectados → Conectar dispositivo</small>
        </div>
      )}

      {pairingCode && status === "connecting" && (
        <div className="manager-whatsapp-qr">
          <p>
            Código de pareamento: <strong>{pairingCode}</strong>
          </p>
          <small>
            No WhatsApp: Aparelhos conectados → Conectar dispositivo → Conectar com número de telefone
          </small>
        </div>
      )}

      <div className="manager-whatsapp-actions">
        {status === "disconnected" && (
          <>
            <div className="manager-whatsapp-test">
              <input
                type="tel"
                placeholder="Número do chip (ex: 21999999999)"
                value={chipPhone}
                onChange={(e) => setChipPhone(e.target.value)}
                title="Com número, a Evolution gera código de pareamento; sem número, tenta QR Code."
              />
            </div>
            <button
              type="button"
              className="manager-primary-button"
              onClick={() => void connect()}
              disabled={connecting}
            >
              <QrCode size={16} />
              {connecting ? "Gerando conexão..." : "Conectar WhatsApp"}
            </button>
          </>
        )}

        {status === "connected" && (
          <>
            <div className="manager-whatsapp-test">
              <input
                type="tel"
                placeholder="Número para teste (ex: 21999999999)"
                value={testPhone}
                onChange={(e) => setTestPhone(e.target.value)}
              />
              <button
                type="button"
                className="manager-primary-button"
                onClick={() => void sendTest()}
                disabled={sending}
              >
                <Send size={14} />
                {sending ? "Enviando..." : "Enviar teste"}
              </button>
            </div>
            <button
              type="button"
              className="text-button manager-whatsapp-disconnect"
              onClick={() => void disconnect()}
            >
              <AlertTriangle size={14} /> Desconectar WhatsApp
            </button>
          </>
        )}

        {status === "connecting" && (
          <button
            type="button"
            className="manager-primary-button"
            onClick={() => void connect()}
            disabled={connecting}
          >
            <QrCode size={16} />
            {connecting ? "Gerando..." : "Gerar novo QR Code"}
          </button>
        )}
      </div>
    </div>
  );
}
