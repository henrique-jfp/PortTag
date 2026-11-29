import { useCallback, useEffect, useRef, useState } from "react";
import { Camera, Loader2, X, Zap, ZapOff } from "lucide-react";

/**
 * Câmera do próprio app.
 *
 * Antes, "Tirar foto" abria a câmera do sistema. Isso tirava o PWA do primeiro
 * plano: o Android aproveitava para encerrar a aba e, ao voltar, o app
 * reiniciava — o porteiro perdia a foto e a leitura nunca acontecia. Aqui o
 * vídeo é lido direto pelo navegador e o quadro é desenhado num canvas pequeno,
 * então nunca existe um arquivo de 12/50 MP para decodificar depois.
 *
 * Se o aparelho não permitir (HTTP, permissão negada, câmera ocupada), quem
 * chamou recebe `onFallback` e usa a câmera do sistema como antes.
 */

/** Lado maior do quadro salvo. A leitura na nuvem usa 1280 px. */
const captureLongEdge = 1600;

type Props = {
  onCapture: (file: File) => void;
  onClose: () => void;
  onFallback: (message: string) => void;
};

function cameraErrorMessage(error: unknown) {
  const name = error instanceof Error ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "Permissão da câmera negada. Autorize o acesso nas configurações do navegador ou use a câmera do celular.";
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") {
    return "Nenhuma câmera disponível neste aparelho. Use a câmera do celular.";
  }
  if (name === "NotReadableError" || name === "AbortError") {
    return "A câmera está sendo usada por outro aplicativo. Feche-o e tente de novo, ou use a câmera do celular.";
  }
  return "Não foi possível abrir a câmera do app. Use a câmera do celular.";
}

function frameToFile(video: HTMLVideoElement) {
  const width = video.videoWidth;
  const height = video.videoHeight;
  if (!width || !height) {
    throw new Error("A câmera ainda não está pronta. Aguarde um instante.");
  }
  const scale = Math.min(1, captureLongEdge / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Não foi possível capturar a foto.");
  context.drawImage(video, 0, 0, canvas.width, canvas.height);
  return new Promise<File>((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        // O buffer do canvas (alguns MB) só pode ser liberado depois que o
        // JPEG foi gerado — zerar antes devolveria uma foto vazia.
        canvas.width = 0;
        canvas.height = 0;
        if (!blob) {
          reject(new Error("Não foi possível capturar a foto."));
          return;
        }
        resolve(
          new File([blob], "etiqueta.jpg", {
            type: "image/jpeg",
            lastModified: Date.now(),
          }),
        );
      },
      "image/jpeg",
      0.86,
    );
  });
}

export function PorterCameraCapture({
  onCapture,
  onClose,
  onFallback,
}: Props) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  // Sem HTTPS (ou navegador antigo) nem tentamos: o erro já nasce visível.
  const supported =
    typeof navigator !== "undefined" &&
    typeof navigator.mediaDevices?.getUserMedia === "function";
  const [error, setError] = useState(
    supported
      ? ""
      : "Este navegador não abre a câmera dentro do app (é preciso HTTPS). Use a câmera do celular.",
  );
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const [torchAvailable, setTorchAvailable] = useState(false);

  const stopStream = useCallback(() => {
    const stream = streamRef.current;
    streamRef.current = null;
    if (!stream) return;
    for (const track of stream.getTracks()) track.stop();
  }, []);

  useEffect(() => {
    if (!supported) return;
    let active = true;

    navigator.mediaDevices
      .getUserMedia({
        audio: false,
        video: {
          facingMode: { ideal: "environment" },
          width: { ideal: 1920 },
          height: { ideal: 1440 },
        },
      })
      .then((stream) => {
        if (!active) {
          for (const track of stream.getTracks()) track.stop();
          return;
        }
        streamRef.current = stream;
        const track = stream.getVideoTracks()[0];
        const capabilities = track?.getCapabilities?.() as
          | { torch?: boolean }
          | undefined;
        setTorchAvailable(Boolean(capabilities?.torch));
        const video = videoRef.current;
        if (!video) return;
        video.srcObject = stream;
        return video
          .play()
          .then(() => {
            if (active) setReady(true);
          })
          .catch(() => {
            if (active) setReady(true);
          });
      })
      .catch((streamError: unknown) => {
        if (!active) return;
        setError(cameraErrorMessage(streamError));
      });

    return () => {
      active = false;
      stopStream();
    };
  }, [stopStream, supported]);

  // Voltar com o botão físico do Android não deve deixar o vídeo ligado.
  useEffect(() => {
    function handleKey(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [onClose]);

  async function toggleTorch() {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track) return;
    const next = !torchOn;
    try {
      // `torch` não está na tipagem do DOM, mas é o que o Chrome expõe.
      await track.applyConstraints({
        advanced: [{ torch: next }],
      } as unknown as MediaTrackConstraints);
      setTorchOn(next);
    } catch {
      setTorchAvailable(false);
    }
  }

  async function handleCapture() {
    const video = videoRef.current;
    if (!video || busy) return;
    setBusy(true);
    try {
      const file = await frameToFile(video);
      stopStream();
      onCapture(file);
    } catch (captureError) {
      setError(
        captureError instanceof Error
          ? captureError.message
          : "Não foi possível capturar a foto.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="porter-camera-overlay" role="dialog" aria-modal="true">
      <div className="porter-camera-stage">
        <video
          ref={videoRef}
          className="porter-camera-video"
          playsInline
          muted
          autoPlay
        />
        {ready && !error && (
          <div className="porter-camera-guide" aria-hidden="true" />
        )}
      </div>

      <div className="porter-camera-topbar">
        <button
          type="button"
          className="porter-camera-icon-button"
          onClick={onClose}
          aria-label="Fechar câmera"
        >
          <X size={22} />
        </button>
        {torchAvailable && (
          <button
            type="button"
            className="porter-camera-icon-button"
            onClick={() => void toggleTorch()}
            aria-label={torchOn ? "Desligar lanterna" : "Ligar lanterna"}
          >
            {torchOn ? <Zap size={22} /> : <ZapOff size={22} />}
          </button>
        )}
      </div>

      <div className="porter-camera-bottombar">
        {error ? (
          <div className="porter-camera-error" role="alert">
            <p>{error}</p>
            <button
              type="button"
              className="porter-camera-fallback"
              onClick={() => {
                stopStream();
                onFallback(error);
              }}
            >
              Usar a câmera do celular
            </button>
          </div>
        ) : (
          <>
            <p className="porter-camera-hint">
              Enquadre a etiqueta inteira. Toque no botão para tirar a foto.
            </p>
            <button
              type="button"
              className="porter-camera-shutter"
              onClick={() => void handleCapture()}
              disabled={!ready || busy}
              aria-label="Tirar foto da etiqueta"
            >
              {busy ? <Loader2 size={26} className="spin" /> : <Camera size={26} />}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
