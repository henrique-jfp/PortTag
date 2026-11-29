import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type PointerEvent,
} from "react";
import {
  AlertTriangle,
  ArrowLeft,
  BookOpen,
  Camera,
  Check,
  ChevronRight,
  ClipboardList,
  Download,
  LogOut,
  PackageCheck,
  Pencil,
  Search,
  X,
} from "lucide-react";
import { useAuth } from "../contexts/AuthContext";
import { AccessExpiredNotice } from "../components/AccessExpiredNotice";
import { Pagination } from "../components/Pagination";
import { PackageNotebook } from "../components/PackageNotebook";
import { BulkUnitField } from "../components/porter/BulkUnitField";
import {
  RECORD_PAGE_SIZE,
  fetchPackageRecords,
  fetchPackageSignature,
} from "../lib/packageQueries";
import {
  bulkReviewReasons,
  duplicateTrackingIds,
  normalizeTrackingCode,
} from "../lib/bulkImportReview";
import {
  barcodeOnlyLabelRead,
  buildLabelDiagnostics,
  checkPortariaBlockMismatch,
  compressPackagePhoto,
  detectDeliveryCompany,
  extractGenericBarcodeTracking,
  extractPackageLabelWithAi,
  extractTrackingCode,
  findAiBlockId,
  matchKnownBarcode,
  preparePackageImage,
  readPackageCodes,
  type AiLabelExtraction,
  type LabelReadResult,
  type PreparedPackageImage,
} from "../lib/packageLabelOcr";
import type { PackageAddressVerification } from "../lib/packageOcr";
import {
  buildPackageNotificationMessage,
  whatsappLink,
  type PackageNotification,
} from "../lib/packageNotifications";
import { supabase } from "../lib/supabase";
import {
  burstConfirmationLabel,
  burstDeliveryLabel,
  burstIssues,
  suggestBurstUnit,
  type BurstDeliveryPerson,
  type BurstIssue,
} from "../lib/burstReception";
import {
  decideLabelSample,
  maybeCollectLabelSample,
  type LabelSample,
  type LabelSampleInput,
} from "../lib/labelLabCollection";
import { loadActiveLabelRules } from "../lib/labelLabActiveRules";
import { PorterCameraCapture } from "../components/porter/PorterCameraCapture";
import {
  clearReceptionDraft,
  dataUrlToFile,
  hasReceptionDraftContent,
  loadReceptionDraft,
  saveReceptionDraft,
  type DraftUnit,
  type DraftView,
  type ReceptionDraft,
} from "../lib/receptionDraft";

/** Evento não padronizado emitido pelo Chrome quando o app pode ser instalado. */
type InstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
};

type PorterAccount = {
  id: string;
  condominium_id: string;
  name: string;
  username: string;
  access_expires_at: string | null;
  home_portaria_id: string | null;
  current_portaria_id: string | null;
  access_revoked_at: string | null;
};

type OperationMode = "single" | "central" | "per_block";

type Condominium = {
  id: string;
  name: string;
  block_count: number;
  cep: string;
  street: string;
  status: "active" | "inactive";
  access_expires_at: string | null;
  operation_mode: OperationMode | null;
  // Pode vir nulo do banco; a verificação de endereço normaliza antes de usar.
  address_number: string | null;
};

type Portaria = {
  id: string;
  condominium_id: string;
  block_id: string | null;
  name: string;
  active: boolean;
};

function condominiumAccessExpired(condominium: Condominium): boolean {
  if (condominium.status !== "active") return true;
  if (!condominium.access_expires_at) return false;
  return new Date(condominium.access_expires_at).getTime() <= Date.now();
}

function portariaLabel(portaria: Portaria | null): string {
  if (!portaria) return "portaria não identificada";
  const name = portaria.name.trim();
  return /^portaria\b/i.test(name) ? name : `Portaria ${name}`;
}

/** Identifica a portaria em serviço sem depender de objetos do banco. */
function portariaSignature(
  currentPortariaId: string | null,
  homePortariaId: string | null,
): string {
  return `${currentPortariaId ?? ""}|${homePortariaId ?? ""}`;
}

/** Unidades sem bloco existem só no modo single/central (ou sem migration). */
function allowsBlocklessUnits(
  mode: OperationMode | null,
  blockCount: number,
): boolean {
  if (mode === "single" || mode === "central") return true;
  if (mode) return false;
  return blockCount === 0;
}

type Block = {
  id: string;
  name: string;
};

type Unit = {
  id: string;
  unit_number: string;
  block_id: string | null;
};

type UnitResident = {
  id: string;
  name: string | null;
  whatsapp: string | null;
};

type AuthorizedResident = {
  unit_id: string;
  name: string | null;
  whatsapp?: string | null;
};

type PackageRecord = {
  id: string;
  unit_number: string;
  block_name: string | null;
  resident_name: string | null;
  recipient_is_resident: boolean;
  sender: string | null;
  delivery_person: string | null;
  tracking_code: string | null;
  received_at: string;
  status: "received" | "collected";
  collected_at: string | null;
  collected_by_name: string | null;
  collected_signature?: string | null;
  is_damaged: boolean;
  last_notified_at: string | null;
};

type PorterView = "home" | "ledger" | "pending";

const UNIT_SEARCH_PAGE_SIZE = 6;

const receiptBucket = "package-receipts";
const maximumImageSize = 10 * 1024 * 1024;
const acceptedImageTypes = new Set(["image/jpeg", "image/png", "image/webp"]);
const packageFields =
  "id, unit_number, block_name, resident_name, recipient_is_resident, sender, delivery_person, tracking_code, received_at, status, collected_at, collected_by_name, is_damaged, last_notified_at";

function formatDate(value: string) {
  return new Date(value).toLocaleString("pt-BR");
}

function nullifEmpty(value: string | null | undefined) {
  const trimmed = (value ?? "").trim();
  return trimmed || null;
}

function getPorterViewFromLocation(): PorterView {
  const view = new URLSearchParams(window.location.search).get("view");
  return view === "ledger" || view === "pending" ? view : "home";
}

const DEVICE_RESOURCE_MESSAGE =
  "O aparelho ficou sem memória para processar a foto. Feche outros aplicativos e tente de novo. As encomendas já salvas no lote não foram perdidas.";
const STORAGE_FULL_MESSAGE =
  "O aparelho está sem espaço para guardar a foto. Libere espaço no celular e tente de novo. As encomendas já salvas no lote não foram perdidas.";

function errorText(error: unknown) {
  return error instanceof Error
    ? `${error.name} ${error.message}`
    : typeof error === "object" && error !== null
      ? `${"name" in error ? String(error.name) : ""} ${
          "message" in error ? String(error.message) : ""
        }`
      : String(error ?? "");
}

/** Falta de memória de verdade: o renderer foi encerrado ao alocar a imagem. */
function isOutOfMemoryError(error: unknown) {
  return /out of memory|outofmemory|memory|mem[oó]ria|alloc|heap|insufficient memory/i.test(
    errorText(error),
  );
}

/** Falta de espaço em disco/cota do navegador. Não é falta de memória. */
function isStorageFullError(error: unknown) {
  return /quota|storage|armazenamento|insufficient space|no space|not enough (storage|space)|falta de espaço|sem espaço|espaço insuficiente|espaço disponível/i.test(
    errorText(error),
  );
}

/**
 * Erros em que repetir a leitura só piora: o aparelho não tem recurso para
 * concluir. Nunca use isto para decidir a mensagem — só para parar de tentar.
 */
function isDeviceResourceError(error: unknown) {
  return isOutOfMemoryError(error) || isStorageFullError(error);
}

function friendlyError(error: unknown, fallback: string) {
  if (isOutOfMemoryError(error)) return DEVICE_RESOURCE_MESSAGE;
  if (isStorageFullError(error)) return STORAGE_FULL_MESSAGE;
  return error instanceof Error && error.message.trim()
    ? `${fallback} ${error.message}`
    : fallback;
}

function monotonicNow() {
  return performance.now();
}

function deliveryPersonStorageKey(condominiumId: string) {
  return `encomenda-last-delivery-person:${condominiumId}`;
}

function readSavedDeliveryPerson(condominiumId: string) {
  try {
    return window.sessionStorage.getItem(deliveryPersonStorageKey(condominiumId)) ?? "";
  } catch {
    return "";
  }
}

function defaultAddressMessage(status: "verified" | "mismatch" | "unknown") {
  if (status === "verified") return "Endereço de destino confirmado na etiqueta.";
  if (status === "mismatch") {
    return "A etiqueta indica um endereço diferente deste condomínio. Confira fisicamente antes de registrar.";
  }
  return "Não foi possível confirmar o endereço automaticamente; confira na etiqueta antes de salvar.";
}

/**
 * Rascunhos gravados antes desta versão guardam a foto em data URL; os novos
 * guardam o Blob direto. Os dois formatos precisam reabrir.
 */
async function draftPhotoToFile(photo: string | Blob, name: string) {
  if (typeof photo === "string") return dataUrlToFile(photo, name);
  if (photo instanceof File) return photo;
  return new File([photo], name, { type: photo.type || "image/jpeg" });
}

/**
 * WebP é ~4x menor que PNG para traço de caneta. Navegador antigo devolve o
 * PNG silenciosamente, então conferimos o prefixo antes de confiar.
 */
function signatureDataUrl(canvas: HTMLCanvasElement) {
  const webp = canvas.toDataURL("image/webp", 0.82);
  return webp.startsWith("data:image/webp")
    ? webp
    : canvas.toDataURL("image/png");
}

/**
 * Estado de uma etiqueta já lida. Serve tanto ao formulário individual quanto
 * à fila de importação. A foto comprimida vai só para a leitura e é descartada
 * depois; nenhuma imagem da etiqueta é enviada ao Storage.
 */
type PackageDraft = {
  /** Arquivo original, guardado para permitir nova tentativa de leitura. */
  source: File;
  /** JPEG comprimido enviado apenas para a leitura da etiqueta. */
  file: File;
  unitId: string;
  unitCandidates: Unit[];
  /** Número lido na etiqueta (inclusive "Complemento: 307"), mesmo sem match. */
  readUnitNumber?: string;
  /** Bloco lido na etiqueta e encontrado no cadastro do condomínio. */
  blockId?: string;
  readBlockName?: string;
  recipientName: string;
  recipientIsResident: boolean;
  company: string;
  deliveryPerson: string;
  trackingCode: string;
  addressVerification: PackageAddressVerification;
  labelRead: LabelReadResult | null;
  ocrMessage: string;
};

type BulkItemStatus = "queued" | "processing" | "done" | "error" | "review";

const bulkStatusLabel: Record<BulkItemStatus, string> = {
  queued: "Na fila",
  processing: "Processando",
  done: "Registrado",
  error: "Erro",
  review: "Revisar",
};

type BulkDuplicateInfo = {
  unitNumber: string;
  blockName: string | null;
  receivedAt: string;
};

type BulkItem = {
  id: string;
  name: string;
  /** Liberado depois do salvamento para não segurar as fotos na memória. */
  source: File | null;
  /** Miniatura local; revogada quando o item é salvo ou removido. */
  previewUrl: string;
  status: BulkItemStatus;
  draft: PackageDraft | null;
  message: string;
  /** Rastreio já registrado no condomínio (pré-checagem do banco). */
  duplicate: BulkDuplicateInfo | null;
  /** Outra foto da mesma fila tem o mesmo rastreio. */
  duplicateInQueue: boolean;
  /** Aceite explícito de rastreio repetido (outro volume). */
  allowDuplicate: boolean;
  createdPackageId: string;
  /** Evita recriar um aviso para os mesmos pacotes neste lote visual. */
  notificationPrepared: boolean;
  /** Apartamento gravado, exibido depois do salvamento. */
  savedUnitLabel: string;
};

type BulkCreateResult = {
  item_index: number;
  package_id: string | null;
  error_message: string | null;
  duplicate_unit_number: string | null;
  duplicate_block_name: string | null;
  duplicate_received_at: string | null;
};

/**
 * Uma leitura por vez. Duas leituras simultâneas mantinham duas fotos, dois
 * bitmaps e dois base64 na memória e derrubavam o WebView de aparelhos fracos.
 */
const BULK_READ_CONCURRENCY = 1;
const BULK_SAVE_LIMIT = 50;

type BulkPackageNotification = {
  id: string | null;
  unit_id: string;
  unit_label: string;
  package_ids: string[];
  channel: string | null;
  recipient: string | null;
  message: string | null;
  status: string;
  skipped_reason: string | null;
};

type BulkManualNotification = {
  unitLabel: string;
  packageCount: number;
  link: string;
};

type BurstStage =
  | "setup"
  | "ready"
  | "reading"
  | "confirm"
  | "acknowledge"
  | "exception"
  | "finished";

type BurstRecord = {
  id: string;
  label: string;
  unitId: string;
  recipientName: string;
  carrier: string;
  trackingCode: string;
};

type PersistedBurst = {
  batchId: string;
  sameDelivery: boolean;
  delivery: BurstDeliveryPerson;
  records: BurstRecord[];
  savedAt: number;
};

const BURST_STATE_TTL_MS = 24 * 60 * 60 * 1000;

function burstStateKey(condominiumId: string) {
  return `encomenda-burst-${condominiumId}`;
}

function readPersistedBurst(condominiumId: string): PersistedBurst | null {
  try {
    const raw = window.localStorage.getItem(burstStateKey(condominiumId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PersistedBurst;
    if (
      !parsed?.batchId ||
      !Array.isArray(parsed.records) ||
      Date.now() - parsed.savedAt > BURST_STATE_TTL_MS
    ) {
      window.localStorage.removeItem(burstStateKey(condominiumId));
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function writePersistedBurst(condominiumId: string, state: PersistedBurst) {
  try {
    window.localStorage.setItem(
      burstStateKey(condominiumId),
      JSON.stringify({ ...state, savedAt: Date.now() }),
    );
  } catch {
    // Estado do lote é conveniência: se o aparelho não gravar, o recebimento
    // continua normalmente — o banco já tem as encomendas salvas.
  }
}

function clearPersistedBurst(condominiumId: string) {
  try {
    window.localStorage.removeItem(burstStateKey(condominiumId));
  } catch {
    // Nada a fazer.
  }
}

type BurstWork = {
  draft: PackageDraft;
  issues: BurstIssue[];
  suggestion: { unitId: string; reason: string } | null;
  addressAcknowledged: boolean;
  duplicate: boolean;
  duplicateAcknowledged: boolean;
  savedId: string | null;
};

type BurstSummary = {
  totalPackages: number;
  unitsNotified: number;
  unitsWithoutWhatsapp: Array<{
    unitId?: string;
    unitLabel: string;
    packageCount: number;
  }>;
  groups: Array<{
    unitId: string;
    unitLabel: string;
    notificationId: string;
    channel: string;
    recipient: string;
    message: string;
    packageCount: number;
    status: string;
  }>;
};

function buildWhatsappLink({
  condominiumName,
  whatsapp,
  unitLabel,
  recipient,
  porterName,
  company,
  trackingCode,
  receivedAt,
}: {
  condominiumName: string;
  whatsapp: string;
  unitLabel: string;
  recipient?: string;
  porterName?: string;
  company?: string;
  trackingCode?: string;
  receivedAt?: string | Date;
}) {
  const message = buildPackageNotificationMessage({
    condominiumName,
    unitLabel,
    recipientName: recipient,
    porterName,
    company,
    trackingCode,
    receivedAt,
  });
  return whatsappLink(whatsapp, message);
}

class DuplicatePackageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DuplicatePackageError";
  }
}

type LabelReadContext = {
  condominium: Condominium;
  units: Unit[];
  blocks: Block[];
  residents: AuthorizedResident[];
  currentBlockId?: string | null;
  onProgress?: (message: string) => void;
  /**
   * Chamado depois do OCR com uma amostra elegível. Não altera o rascunho, o
   * texto da tela nem a decisão de endereço; o envio é inteiramente opcional.
   */
  onSample?: (
    sample: LabelSample,
    compressed: Awaited<ReturnType<typeof compressPackagePhoto>>,
  ) => void;
  /** Prazo da chamada de IA. A rajada usa mais tempo que o recebimento isolado. */
  timeoutMs?: number;
  /**
   * Linha de diagnóstico exibida no painel de leitura. Não é mensagem de
   * progresso: serve para o suporte saber onde a foto parou (compressão,
   * envio, nuvem ou código de barras) sem precisar de logcat.
   */
  onLog?: (line: string) => void;
};

function draftFromAi(
  ai: AiLabelExtraction<Unit>,
  barcodeValues: string[],
  file: File,
  source: File,
  blocks: Block[],
  currentBlockId?: string | null,
): PackageDraft {
  const detectedRecipient = ai.recipientName.trim();
  const barcodeMatch = matchKnownBarcode(barcodeValues);
  const localCode =
    barcodeValues.map((value) => extractTrackingCode(value)).find(Boolean) ?? "";
  const genericBarcodeCode = extractGenericBarcodeTracking(barcodeValues);
  // Código de barras lido na foto original vence a IA quando bate com um
  // formato conhecido; para transportadoras desconhecidas, o código genérico
  // do barcode/QR serve de fallback se o OCR não trouxe rastreio.
  const code =
    barcodeMatch?.code || ai.trackingCode || localCode || genericBarcodeCode;
  const carrier =
    barcodeMatch?.carrier ||
    ai.carrier ||
    detectDeliveryCompany(`${barcodeValues.join("\n")}\n${code}`);

  const blockMismatch = checkPortariaBlockMismatch(
    ai.blockName,
    blocks,
    currentBlockId,
  );

  // Quando a etiqueta traz o bloco, ele desempata apartamentos repetidos em
  // torres diferentes e passa a valer também no seletor da tela. Em portaria
  // independente, se o bloco da etiqueta for outro, nunca seleciona unidade.
  const blockId = blockMismatch ? "" : findAiBlockId(ai.blockName, blocks);
  const unitCandidates = blockMismatch ? [] : ai.unitCandidates;
  let unitId = blockMismatch ? "" : ai.unitId;
  if (!unitId && blockId) {
    const inBlock = unitCandidates.filter(
      (unit) => unit.block_id === blockId,
    );
    if (inBlock.length === 1) unitId = inBlock[0].id;
  }

  const diag = ai.diagnostics;
  const transcript = [
    `origem: nuvem (${ai.durationMs} ms)`,
    ...(diag?.engine ? [`motor: ${diag.engine}`] : []),
    ...(diag
      ? [
          `tempos: ocr ${diag.ocrMs ?? "-"} ms · ia ${diag.aiMs ?? "-"} ms · ${diag.ocrWords ?? "-"} palavras`,
        ]
      : []),
    ...(diag?.aiUsed?.length
      ? [`campos IA ancorados: ${diag.aiUsed.join(", ")}`]
      : diag?.aiError
        ? [`IA indisponível: ${diag.aiError}`]
        : diag
          ? ["campos IA: nenhum (somente regras)"]
          : []),
    `destinatario: ${ai.recipientName || "-"}`,
    `unidade: ${ai.unitNumber || "-"}${ai.blockName ? ` / ${ai.blockName}` : ""}`,
    `candidatos no cadastro: ${
      ai.unitCandidates.length
        ? ai.unitCandidates.map((unit) => unit.unit_number).join(", ")
        : "nenhum"
    }`,
    `transportadora: ${carrier || "-"}`,
    `rastreio: ${code || "-"}${barcodeMatch ? " (código de barras)" : ""}`,
    `codigo barras: ${
      barcodeMatch
        ? `${barcodeMatch.code} / ${barcodeMatch.carrier}`
        : barcodeValues.join(" | ") || "-"
    }`,
    `cep destino: ${ai.destinationCep || "-"}`,
    `endereco destino: ${
      [ai.destinationStreet, ai.destinationNumber].filter(Boolean).join(", ") || "-"
    }`,
    `status: ${ai.addressStatus}`,
    `motivo: ${ai.addressReason || "-"}`,
    ...(diag?.ocrText ? ["", "--- OCR Vision ---", diag.ocrText] : []),
  ].join("\n");

  const detectedFields = [
    detectedRecipient ? "destinatário" : "",
    unitId ? "apartamento" : "",
    carrier ? "empresa" : "",
    code ? "rastreio" : "",
    barcodeMatch ? "código de barras" : "",
    ai.addressStatus === "verified" ? "endereço" : "",
  ].filter(Boolean);

  const blockMismatchMessage = blockMismatch
    ? `Esta etiqueta indica ${blockMismatch.targetBlockName}, mas você está na portaria de ${blockMismatch.currentBlockName}. Não receba aqui — encaminhe para a portaria correta.`
    : "";

  const addressVerification: PackageAddressVerification = blockMismatch
    ? {
        status: "mismatch",
        message: blockMismatchMessage,
      }
    : {
        status: ai.addressStatus,
        message: ai.addressReason || defaultAddressMessage(ai.addressStatus),
      };

  // A etiqueta pode indicar um número que não existe no cadastro (ou que
  // aparece em mais de uma unidade). Nesse caso o campo não pode ser preenchido
  // sozinho — mas o porteiro precisa saber qual número foi lido.
  const unitHint = blockMismatch
    ? ` ${blockMismatchMessage}`
    : ai.unitNumber && !unitId && unitCandidates.length === 0
      ? ` A etiqueta indica a unidade ${ai.unitNumber}, que não está no cadastro deste condomínio; selecione o apartamento manualmente.`
      : ai.unitNumber && !unitId && unitCandidates.length > 1
        ? ` A etiqueta indica a unidade ${ai.unitNumber}; escolha entre as sugestões acima.`
        : "";
  const readMessage = detectedFields.length
    ? `Leitura na nuvem concluída: ${detectedFields.join(", ")}. Confira os dados.`
    : "Leitura na nuvem concluída, mas o endereço não foi confirmado automaticamente. Confira a etiqueta antes de salvar.";

  return {
    source,
    file,
    unitId,
    unitCandidates,
    readUnitNumber: ai.unitNumber,
    blockId,
    readBlockName: ai.blockName,
    recipientName: detectedRecipient,
    recipientIsResident: false,
    company: carrier,
    deliveryPerson: "",
    trackingCode: code,
    addressVerification,
    labelRead: {
      text: transcript,
      numericText: ai.destinationCep,
      barcodeValues,
      attempts: [
        {
          pass: "nuvem",
          durationMs: ai.durationMs,
          characters: transcript.replace(/\s/g, "").length,
        },
      ],
      durationMs: ai.durationMs,
      cropped: false,
      postalCodes: ai.postalCodes,
    },
    ocrMessage: `${readMessage}${unitHint}`,
  };
}

function draftFromBarcodeOnly(
  label: LabelReadResult,
  file: File,
  source: File,
): PackageDraft {
  const barcodeMatch = matchKnownBarcode(label.barcodeValues);
  const code =
    barcodeMatch?.code ||
    label.barcodeValues.map((value) => extractTrackingCode(value)).find(Boolean) ||
    extractGenericBarcodeTracking(label.barcodeValues) ||
    "";
  const detectedCompany =
    barcodeMatch?.carrier ||
    (code ? detectDeliveryCompany(code) : "");

  const detectedFields = [
    detectedCompany ? "empresa" : "",
    code ? "rastreio" : "",
  ].filter(Boolean);
  const detail =
    label.error instanceof Error ? label.error.message : "A nuvem não respondeu.";
  const ocrMessage = detectedFields.length
    ? `Leitura na nuvem indisponível (${detail}). Código de barras: ${detectedFields.join(", ")}. Preencha unidade e morador manualmente e confira a etiqueta antes de salvar.`
    : `Leitura na nuvem indisponível (${detail}). Sem leitura automática: preencha unidade, morador e os demais dados manualmente.`;

  return {
    source,
    file,
    unitId: "",
    unitCandidates: [],
    readUnitNumber: "",
    blockId: "",
    readBlockName: "",
    recipientName: "",
    recipientIsResident: false,
    company: detectedCompany,
    deliveryPerson: "",
    trackingCode: code,
    addressVerification: {
      status: "unknown",
      message: "Leitura na nuvem indisponível; confira o endereço na etiqueta.",
    },
    labelRead: label,
    ocrMessage,
  };
}

/**
 * A leitura pode devolver mais de um candidato quando dois blocos têm o mesmo
 * número de apartamento. Com o bloco identificado na etiqueta, escolher o
 * candidato daquele bloco evita deixar o campo só com sugestões.
 */
function resolveDraftUnitId(draft: PackageDraft): string {
  if (draft.unitId) return draft.unitId;
  const scoped = draft.blockId
    ? draft.unitCandidates.filter((unit) => unit.block_id === draft.blockId)
    : draft.unitCandidates;
  return scoped.length === 1 ? scoped[0].id : "";
}

type Settled<T> =
  | { ok: true; value: T }
  | { ok: false; error: unknown };

function settled<T>(promise: Promise<T>): Promise<Settled<T>> {
  return promise.then(
    (value) => ({ ok: true, value } as const),
    (error: unknown) => ({ ok: false, error } as const),
  );
}

/**
 * Uma foto, uma leitura: Vision + regras na nuvem. Sem nuvem, o máximo que o
 * aparelho faz é ler o código de barras da foto original; nome, unidade e
 * endereço ficam para o preenchimento manual. Não toca no estado do React para
 * que a mesma função sirva à fila de importação.
 */
async function readLabelFromPhoto(
  image: File,
  ctx: LabelReadContext,
  options?: { compressed?: Awaited<ReturnType<typeof compressPackagePhoto>> },
): Promise<PackageDraft> {
  ctx.onProgress?.("Preparando a foto para leitura...");
  const preparedRef: { current: PreparedPackageImage | null } = {
    current: null,
  };
  // O chamador pode ter comprimido antes para salvar o rascunho no aparelho.
  const compressed = options?.compressed ?? (await compressPackagePhoto(image));

  // Decisão determinística e tardia: só roda quando o OCR já terminou e nunca
  // devolve valor para a leitura. A imagem reaproveitada é a mesma do OCR.
  const notifySample = (input: LabelSampleInput) => {
    const decision = decideLabelSample(input);
    if (!decision.collect) return;
    ctx.onSample?.(
      {
        ...input,
        condominiumId: ctx.condominium.id,
        reasons: decision.reasons,
      },
      compressed,
    );
  };

  // A foto original só precisa ser decodificada de novo para o código de
  // barras. Quando a nuvem devolve rastreio, esse segundo bitmap nunca era
  // usado — e era ele que estourava a memória do WebView.
  const preparedFor = async () => {
    preparedRef.current ??= await preparePackageImage(image);
    return preparedRef.current;
  };

  try {

    const cloudStartedAt = monotonicNow();
    const aiResult = await settled(
      extractPackageLabelWithAi({
        client: supabase,
        condominiumId: ctx.condominium.id,
        imageBase64: compressed.base64,
        mimeType: compressed.mimeType,
        expectedAddress: {
          cep: ctx.condominium.cep,
          street: ctx.condominium.street,
          address_number: ctx.condominium.address_number,
        },
        units: ctx.units,
        blocks: ctx.blocks,
        residents: ctx.residents,
        currentBlockId: ctx.currentBlockId,
        timeoutMs: ctx.timeoutMs,
      }),
    );
    const cloudMs = Math.round(monotonicNow() - cloudStartedAt);
    if (aiResult.ok) {
      ctx.onLog?.(`nuvem ok em ${cloudMs} ms (${aiResult.value.diagnostics?.engine ?? "vision"})`);
    } else {
      const reason =
        aiResult.error instanceof Error ? aiResult.error.message : String(aiResult.error);
      ctx.onLog?.(`nuvem falhou em ${cloudMs} ms: ${reason.slice(0, 120)}`);
    }

    // O leitor de barras roda quando falta o rastreio ou quando a
    // transportadora não foi identificada (etiqueta desconhecida).
    const needsBarcode =
      !aiResult.ok || !aiResult.value.trackingCode || !aiResult.value.carrier;
    if (needsBarcode) ctx.onLog?.("lendo código de barras na cópia reduzida");
    const barcodeValues = needsBarcode
      ? await preparedFor()
          .then((prepared) => readPackageCodes(prepared.preview))
          .catch(() => [] as string[])
      : [];

    if (aiResult.ok) {
      const ai = aiResult.value;
      const matchedUnit = ai.unitCandidates.find(
        (unit) => unit.id === ai.unitId,
      );
      notifySample({
        carrier: ai.carrier,
        trackingCode: ai.trackingCode,
        recipientName: ai.recipientName,
        // Mesmo quando o número não existe no cadastro (ou é ambíguo), a
        // amostra deve registrar o que foi lido — não um campo vazio.
        unitNumber: matchedUnit?.unit_number || ai.unitNumber,
        unitCandidateCount: ai.unitCandidates.length,
        addressStatus: ai.addressStatus,
        ocrChars: ai.diagnostics?.ocrChars ?? 0,
        ocrText: ai.diagnostics?.ocrText ?? "",
        aiUsed: ai.diagnostics?.aiUsed,
        aiError: ai.diagnostics?.aiError,
        aiSkipped: ai.diagnostics?.aiSkipped,
      });
      return draftFromAi(
        ai,
        barcodeValues,
        compressed.file,
        image,
        ctx.blocks,
        ctx.currentBlockId,
      );
    }

    const detail =
      aiResult.error instanceof Error
        ? aiResult.error.message.replace(/\s+/g, " ").trim()
        : "A leitura na nuvem não respondeu.";
    ctx.onProgress?.("Leitura na nuvem indisponível; verificando o código de barras...");

    const label = barcodeOnlyLabelRead(
      barcodeValues,
      detail.slice(0, 240) || "A leitura na nuvem não respondeu.",
    );
    const draft = draftFromBarcodeOnly(label, compressed.file, image);
    notifySample({
      carrier: draft.company,
      trackingCode: draft.trackingCode,
      recipientName: "",
      unitNumber: "",
      unitCandidateCount: 0,
      addressStatus: "unknown",
      ocrChars: 0,
      ocrText: "",
      aiError: detail,
    });
    return draft;
  } finally {
    preparedRef.current?.dispose();
  }
}

/**
 * Dispara a coleta em uma tarefa separada, depois do OCR e da atualização da
 * tela. Não há await, loading, confirmação nem mensagem nova: se falhar, o
 * recebimento segue normalmente e a amostra simplesmente não entra na fila.
 */
function collectLabelSampleInBackground(
  sample: LabelSample,
  compressed: Awaited<ReturnType<typeof compressPackagePhoto>>,
) {
  setTimeout(() => {
    void maybeCollectLabelSample({ client: supabase, sample, compressed }).catch(
      () => {},
    );
  }, 0);
}

/**
 * Grava o recebimento. A foto da etiqueta não é enviada ao Storage: ela só
 * existe na memória durante a leitura. Quando há avaria, uma foto separada do
 * volume inteiro é anexada e removida pela limpeza após 20 dias.
 */
async function persistPackage(
  draft: PackageDraft,
  ctx: {
    userId: string;
    condominiumId: string;
    unit: Unit;
    company: string;
    deliveryPerson: string;
    allowDuplicate: boolean;
    isDamaged: boolean;
    damageFile: File | null;
  },
): Promise<{ id: string }> {
  const trimmedTrackingCode = draft.trackingCode.trim();
  if (trimmedTrackingCode && !ctx.allowDuplicate) {
    const { data: duplicateRows } = await supabase.rpc("find_duplicate_package", {
      p_condominium_id: ctx.condominiumId,
      p_tracking_code: trimmedTrackingCode,
    });
    const duplicate = (
      Array.isArray(duplicateRows) ? duplicateRows[0] : duplicateRows
    ) as
      | {
          unit_number: string;
          block_name: string | null;
          received_at: string;
        }
      | null;
    if (duplicate?.unit_number) {
      throw new DuplicatePackageError(
        `Já existe uma encomenda com o rastreio ${trimmedTrackingCode}: ${
          duplicate.block_name ? `${duplicate.block_name} · ` : ""
        }${duplicate.unit_number}, recebida em ${formatDate(duplicate.received_at)}. Se for outro volume, registre mesmo assim.`,
      );
    }
  }

  let damagePath: string | null = null;
  if (ctx.isDamaged && ctx.damageFile) {
    const evidence = await compressPackagePhoto(ctx.damageFile, {
      longEdge: 1920,
      quality: 0.85,
    });
    damagePath = `${ctx.condominiumId}/${ctx.unit.block_id ?? "no-block"}/${ctx.userId}/damage-${crypto.randomUUID()}.jpg`;
    const { error: uploadError } = await supabase.storage
      .from(receiptBucket)
      .upload(damagePath, evidence.file, {
        contentType: "image/jpeg",
        cacheControl: "3600",
        upsert: false,
      });
    if (uploadError) {
      throw new Error(
        `Não foi possível enviar a foto da avaria. ${uploadError.message}`,
      );
    }
  }

  const { data: createdPackageId, error: createError } = await supabase.rpc(
    "create_package",
    {
      p_condominium_id: ctx.condominiumId,
      p_unit_id: ctx.unit.id,
      p_receipt_path: damagePath,
      p_sender: ctx.company.trim(),
      p_delivery_person: ctx.deliveryPerson.trim(),
      p_tracking_code: trimmedTrackingCode || null,
      p_resident_name: draft.recipientName.trim(),
      p_recipient_is_resident: draft.recipientIsResident,
      p_is_damaged: ctx.isDamaged,
    },
  );

  if (createError) {
    if (damagePath) {
      await supabase.storage.from(receiptBucket).remove([damagePath]);
    }
    throw new Error(createError.message);
  }

  return {
    id: typeof createdPackageId === "string" ? createdPackageId : "",
  };
}

export function PorterReception() {
  const { user, signOut } = useAuth();
  const imageInput = useRef<HTMLInputElement>(null);
  const damageInput = useRef<HTMLInputElement>(null);
  const bulkInput = useRef<HTMLInputElement>(null);
  const burstInput = useRef<HTMLInputElement>(null);
  // Câmera do próprio app: evita mandar a aba para segundo plano (o Android
  // encerrava o PWA e o app "reiniciava" ao voltar da câmera do sistema).
  const [cameraOpen, setCameraOpen] = useState(false);
  const cameraTarget = useRef<"single" | "burst">("single");
  const signatureCanvas = useRef<HTMLCanvasElement>(null);
  const signatureHasInk = useRef(false);
  const hasInternalHistory = useRef(false);
  const receiveForm = useRef<HTMLFormElement>(null);
  const allowDuplicate = useRef(false);
  // Invalida leituras antigas quando o porteiro cancela ou troca de foto, para
  // que um resultado tardio não reapareça depois de voltar à tela inicial.
  const readRequestId = useRef(0);
  const [loading, setLoading] = useState(true);
  const loadingRef = useRef(true);
  const [account, setAccount] = useState<PorterAccount | null>(null);
  const [currentPortaria, setCurrentPortaria] = useState<Portaria | null>(null);
  const [homePortaria, setHomePortaria] = useState<Portaria | null>(null);
  // Mudanças de portaria remontam o caderno para limpar filtros e paginação.
  const [portariaViewToken, setPortariaViewToken] = useState(0);
  const portariaSignatureRef = useRef("");
  const refreshPortariaInFlight = useRef(false);
  const gatehouseContextRef = useRef<{
    condominiumId: string;
    includeBlockless: boolean;
    accessBlocked: boolean;
  }>({ condominiumId: "", includeBlockless: false, accessBlocked: false });
  const reloadScopedDataRef = useRef<(portaria: Portaria | null) => Promise<void>>(
    () => Promise.resolve(),
  );
  const [condominium, setCondominium] = useState<Condominium | null>(null);
  const [condominiumAccessBlocked, setCondominiumAccessBlocked] =
    useState(false);
  const [supportNoticeOpen, setSupportNoticeOpen] = useState(false);
  const [activeView, setActiveView] = useState<PorterView>(
    getPorterViewFromLocation,
  );
  const [blocks, setBlocks] = useState<Block[]>([]);
  const [units, setUnits] = useState<Unit[]>([]);
  const [authorizedResidents, setAuthorizedResidents] = useState<
    AuthorizedResident[]
  >([]);
  const [pendingPackages, setPendingPackages] = useState<PackageRecord[]>([]);
  const [pendingCount, setPendingCount] = useState(0);
  const pendingLoadedRef = useRef(false);
  const [unitSearchQuery, setUnitSearchQuery] = useState("");
  const [searchedUnitId, setSearchedUnitId] = useState("");
  const [unitResidents, setUnitResidents] = useState<UnitResident[]>([]);
  const [unitPackages, setUnitPackages] = useState<PackageRecord[]>([]);
  const [unitTotal, setUnitTotal] = useState(0);
  const [unitPending, setUnitPending] = useState<PackageRecord[]>([]);
  const [unitPage, setUnitPage] = useState(1);
  const [unitSearchPage, setUnitSearchPage] = useState(1);
  const [isLoadingUnitDetails, setIsLoadingUnitDetails] = useState(false);
  const [unitDetailsError, setUnitDetailsError] = useState("");
  const [pendingPage, setPendingPage] = useState(1);
  const [signatureCache, setSignatureCache] = useState<
    Record<string, string | null>
  >({});
  const [pageError, setPageError] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState("");
  const [isDamaged, setIsDamaged] = useState(false);
  const [damageFile, setDamageFile] = useState<File | null>(null);
  const [damagePreviewUrl, setDamagePreviewUrl] = useState("");
  const [isReading, setIsReading] = useState(false);
  const [ocrMessage, setOcrMessage] = useState("");
  const [unitCandidates, setUnitCandidates] = useState<Unit[]>([]);
  const [unitId, setUnitId] = useState("");
  const [readUnitNumber, setReadUnitNumber] = useState("");
  const [selectedBlockId, setSelectedBlockId] = useState("");
  const [deliveryPerson, setDeliveryPerson] = useState("");
  const [company, setCompany] = useState("");
  const [trackingCode, setTrackingCode] = useState("");
  const [trackingCodeDetected, setTrackingCodeDetected] = useState(false);
  const [recipientName, setRecipientName] = useState("");
  const [recipientNameDetected, setRecipientNameDetected] = useState(false);
  const [recipientIsResident, setRecipientIsResident] = useState(false);
  const [addressVerification, setAddressVerification] =
    useState<PackageAddressVerification | null>(null);
  const [lastLabelRead, setLastLabelRead] = useState<LabelReadResult | null>(
    null,
  );
  const [isSaving, setIsSaving] = useState(false);
  const [successMessage, setSuccessMessage] = useState("");
  const [notificationMessage, setNotificationMessage] = useState("");
  const [notifyingId, setNotifyingId] = useState("");
  const [notificationLink, setNotificationLink] = useState("");
  /** Confirmação do recebimento do entregador feita no ato do cadastro (padrão true para aviso automático). */
  const [notifyOnReceive, setNotifyOnReceive] = useState(true);
  const [duplicateWarning, setDuplicateWarning] = useState("");
  const [collectionBaseId, setCollectionBaseId] = useState("");
  /** null = todos os pacotes do grupo; array = desmarques feitos pelo porteiro. */
  const [collectionSelectionOverride, setCollectionSelectionOverride] = useState<
    string[] | null
  >(null);
  const [collectionName, setCollectionName] = useState("");
  const [porterConfirmed, setPorterConfirmed] = useState(false);
  const [hasSignature, setHasSignature] = useState(false);
  const [savingCollection, setSavingCollection] = useState(false);
  const [mismatchAcknowledged, setMismatchAcknowledged] = useState(false);
  const [savedDeliveryPersonRevision, setSavedDeliveryPersonRevision] =
    useState(0);
  const [bulkItems, setBulkItems] = useState<BulkItem[]>([]);
  const [bulkRunning, setBulkRunning] = useState(false);
  const [bulkNotifying, setBulkNotifying] = useState(false);
  // No fluxo de lote, avisar é a ação esperada. A caixa continua disponível
  // para o porteiro desmarcar quando for necessário apenas registrar.
  const [bulkNotifyOnReceive, setBulkNotifyOnReceive] = useState(true);
  /** Aceite único do lote: cobre endereço divergente e leitura inconclusiva. */
  const [bulkAddressAttested, setBulkAddressAttested] = useState(false);
  const [bulkNotificationMessage, setBulkNotificationMessage] = useState("");
  const [bulkManualNotifications, setBulkManualNotifications] = useState<
    BulkManualNotification[]
  >([]);
  const [bulkCompany, setBulkCompany] = useState("");
  const [bulkDeliveryPerson, setBulkDeliveryPerson] = useState("");
  // Recebimento em rajada: foto -> gravação imediata -> confirmação curta.
  const [burstEnabled, setBurstEnabled] = useState(false);
  const [burstStage, setBurstStage] = useState<BurstStage>("setup");
  const [burstBatchId, setBurstBatchId] = useState("");
  const [burstSameDelivery, setBurstSameDelivery] = useState(true);
  const [burstDelivery, setBurstDelivery] = useState<BurstDeliveryPerson>({
    name: "",
    document: "",
  });
  const [burstRecords, setBurstRecords] = useState<BurstRecord[]>([]);
  const [burstWork, setBurstWork] = useState<BurstWork | null>(null);
  const [burstBusy, setBurstBusy] = useState(false);
  const [burstMessage, setBurstMessage] = useState("");
  const [burstSummary, setBurstSummary] = useState<BurstSummary | null>(null);
  const [burstPreviewUrl, setBurstPreviewUrl] = useState("");
  const burstRestoredRef = useRef(false);
  const [installPrompt, setInstallPrompt] = useState<InstallPromptEvent | null>(
    null,
  );
  const bulkCancelled = useRef(false);
  /** Fila como fonte de verdade durante as leituras simultâneas. */
  const bulkItemsRef = useRef<BulkItem[]>([]);
  const bulkPreviewUrls = useRef<Set<string>>(new Set());
  const accessBlockedRef = useRef(false);
  const unitDetailsRequest = useRef(0);
  const draftReady = useRef(false);
  const buildDraftRef = useRef<() => Promise<ReceptionDraft | null>>(
    () => Promise.resolve(null),
  );
  const restoredSignature = useRef("");
  const [readLog, setReadLog] = useState<string[]>([]);
  const readLogStart = useRef(0);

  function logRead(message: string) {
    const elapsed = Math.round(monotonicNow() - readLogStart.current);
    setReadLog((current) => [...current.slice(-40), `${elapsed} ms · ${message}`]);
  }

  // Toda consulta e todo caderno do porteiro usam a portaria atual — inclusive
  // quando ele está em plantão fora da portaria de origem.
  const currentBlockId = currentPortaria?.block_id ?? null;
  const hasBlocks = Boolean(condominium?.block_count || blocks.length);
  const availableBlocks = currentBlockId
    ? blocks.filter((block) => block.id === currentBlockId)
    : blocks;
  const selectableUnits = selectedBlockId
    ? units.filter((unit) => unit.block_id === selectedBlockId)
    : units;
  const includeBlocklessUnits = condominium
    ? allowsBlocklessUnits(condominium.operation_mode, condominium.block_count)
    : false;
  const onPlantation = Boolean(
    currentPortaria &&
      account?.home_portaria_id &&
      account.home_portaria_id !== currentPortaria.id,
  );

  // O listener de foco vive fora do ciclo de render; estes refs entregam sempre
  // o contexto mais recente sem re-registrar eventos a cada mudança de estado.
  useEffect(() => {
    loadingRef.current = loading;
    gatehouseContextRef.current = {
      condominiumId: account?.condominium_id ?? "",
      includeBlockless: includeBlocklessUnits,
      accessBlocked: condominiumAccessBlocked || accessBlockedRef.current,
    };
  }, [loading, account?.condominium_id, includeBlocklessUnits, condominiumAccessBlocked]);

  const selectedUnit = useMemo(
    () => units.find((unit) => unit.id === unitId) ?? null,
    [unitId, units],
  );
  const lastDeliveryPerson = useMemo(() => {
    // A revisão força uma nova leitura do sessionStorage após salvar.
    void savedDeliveryPersonRevision;
    return account ? readSavedDeliveryPerson(account.condominium_id) : "";
  }, [account, savedDeliveryPersonRevision]);
  const selectedUnitResidentNames = selectedUnit
    ? authorizedResidents
        .filter((resident) => resident.unit_id === selectedUnit.id)
        .map((resident) => resident.name?.trim() ?? "")
        .filter(Boolean)
    : [];
  const selectedSearchUnit = useMemo(
    () => units.find((unit) => unit.id === searchedUnitId) ?? null,
    [searchedUnitId, units],
  );
  const pendingUnitPackages = unitPending;
  const matchingSearchUnits = useMemo(() => {
    const query = unitSearchQuery.trim().toLocaleLowerCase("pt-BR");
    if (!query) return [];
    return units.filter((unit) =>
      unit.unit_number.toLocaleLowerCase("pt-BR").includes(query),
    );
  }, [unitSearchQuery, units]);
  const unitSearchResults = useMemo(
    () =>
      matchingSearchUnits.slice(
        (unitSearchPage - 1) * UNIT_SEARCH_PAGE_SIZE,
        unitSearchPage * UNIT_SEARCH_PAGE_SIZE,
      ),
    [matchingSearchUnits, unitSearchPage],
  );
  const safePendingPage = Math.min(
    pendingPage,
    Math.max(1, Math.ceil(pendingPackages.length / RECORD_PAGE_SIZE)),
  );
  const visiblePackages = pendingPackages.slice(
    (safePendingPage - 1) * RECORD_PAGE_SIZE,
    safePendingPage * RECORD_PAGE_SIZE,
  );
  const bulkCounts = useMemo(
    () => ({
      done: bulkItems.filter((item) => item.status === "done").length,
      review: bulkItems.filter((item) => item.status === "review").length,
      error: bulkItems.filter((item) => item.status === "error").length,
      pending: bulkItems.filter(
        (item) => item.status === "queued" || item.status === "processing",
      ).length,
    }),
    [bulkItems],
  );
  const bulkSaveableItems = useMemo(
    () =>
      bulkItems.filter((item) => {
        if (item.status !== "review" || !item.draft) return false;
        return (
          bulkReviewReasons({
            unitId: item.draft.unitId,
            unitExists: units.some((unit) => unit.id === item.draft?.unitId),
            deliveryPerson: item.draft.deliveryPerson,
            addressStatus: item.draft.addressVerification.status,
            addressAcknowledged: bulkAddressAttested,
            duplicate: Boolean(item.duplicate || item.duplicateInQueue),
            allowDuplicate: item.allowDuplicate,
          }).length === 0
        );
      }),
    [bulkItems, bulkAddressAttested, units],
  );
  const bulkAddressPendingCount = useMemo(
    () =>
      bulkItems.filter(
        (item) =>
          item.status === "review" &&
          item.draft &&
          item.draft.addressVerification.status !== "verified",
      ).length,
    [bulkItems],
  );
  const bulkDuplicatePendingCount = useMemo(
    () =>
      bulkItems.filter(
        (item) =>
          item.status === "review" &&
          (item.duplicate || item.duplicateInQueue) &&
          !item.allowDuplicate,
      ).length,
    [bulkItems],
  );
  const hasBulkDefaults = Boolean(
    bulkDeliveryPerson.trim() || lastDeliveryPerson.trim() || bulkCompany.trim(),
  );
  const batchCandidates = useMemo(() => {
    if (!collectionBaseId) return [];
    const base = pendingPackages.find((item) => item.id === collectionBaseId);
    if (!base) return [];
    return pendingPackages.filter(
      (item) =>
        item.unit_number === base.unit_number &&
        (item.block_name ?? "") === (base.block_name ?? ""),
    );
  }, [collectionBaseId, pendingPackages]);
  const collectionCandidateIds = useMemo(
    () => batchCandidates.map((item) => item.id),
    [batchCandidates],
  );
  const selectedCollectionIds =
    collectionSelectionOverride ?? collectionCandidateIds;
  const batchBase = batchCandidates.find((item) => item.id === collectionBaseId);

  // Regras publicadas no Label Lab são carregadas em segundo plano, sem
  // loading, aviso ou etapa extra: só o leitor local das fallback as consome.
  useEffect(() => {
    void loadActiveLabelRules(supabase);
  }, []);

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  // As miniaturas da fila vivem até o item ser salvo ou removido. Ao sair da
  // tela, devolvemos os blobs para o navegador.
  useEffect(() => {
    const urls = bulkPreviewUrls.current;
    return () => {
      for (const url of urls) URL.revokeObjectURL(url);
      urls.clear();
    };
  }, []);

  // Um lote não pode depender só da memória da aba: se o WebView for
  // reiniciado, as encomendas já salvas continuam no banco e o lote precisa
  // voltar para poder ser finalizado.
  useEffect(() => {
    if (!condominium?.id || loading) return;
    burstRestoredRef.current = true;
    const saved = readPersistedBurst(condominium.id);
    if (!saved) return;
    setBurstEnabled(true);
    setBurstBatchId(saved.batchId);
    setBurstSameDelivery(saved.sameDelivery);
    setBurstDelivery(saved.delivery ?? { name: "", document: "" });
    setBurstRecords(saved.records ?? []);
    setBurstWork(null);
    setBurstStage("ready");
    setBurstMessage(
      "Lote recuperado. Continue fotografando ou finalize as encomendas já salvas.",
    );
  }, [condominium?.id, loading]);

  useEffect(() => {
    if (!burstRestoredRef.current || !condominium?.id) return;
    if (!burstEnabled || !burstBatchId || burstStage === "finished") {
      clearPersistedBurst(condominium.id);
      return;
    }
    writePersistedBurst(condominium.id, {
      batchId: burstBatchId,
      sameDelivery: burstSameDelivery,
      delivery: burstDelivery,
      records: burstRecords,
      savedAt: Date.now(),
    });
  }, [
    condominium?.id,
    burstEnabled,
    burstBatchId,
    burstStage,
    burstSameDelivery,
    burstDelivery,
    burstRecords,
  ]);

  // O Chrome só dispara este evento quando considera o app instalável. Usar o
  // prompt dele garante um app standalone, e não um atalho com barra de URL.
  useEffect(() => {
    function handleBeforeInstall(event: Event) {
      event.preventDefault();
      setInstallPrompt(event as InstallPromptEvent);
    }
    function handleInstalled() {
      setInstallPrompt(null);
      setSuccessMessage(
        "App instalado. Se o ícone não apareceu na tela inicial, abra a gaveta de apps, procure “PortTag” e toque e segure no ícone para adicionar à tela inicial.",
      );
    }
    window.addEventListener("beforeinstallprompt", handleBeforeInstall);
    window.addEventListener("appinstalled", handleInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", handleBeforeInstall);
      window.removeEventListener("appinstalled", handleInstalled);
    };
  }, []);

  useEffect(() => {
    function handlePopState() {
      const params = new URLSearchParams(window.location.search);
      const requestedView = getPorterViewFromLocation();
      const view = accessBlockedRef.current ? "home" : requestedView;
      if (view !== requestedView) setSupportNoticeOpen(true);
      setActiveView(view);
      if (view === "pending") setPendingPage(1);
      setCollectionBaseId(params.get("collect") ?? "");
      setCollectionSelectionOverride(null);
      setCollectionName("");
      setPorterConfirmed(false);
      setHasSignature(false);
      signatureHasInk.current = false;
      hasInternalHistory.current = view !== "home";
    }

    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, []);

  useEffect(() => {
    let active = true;

    async function loadPorter() {
      if (!user) {
        setLoading(false);
        return;
      }

      const { data: porterData, error: porterError } = await supabase
        .from("porter_accounts")
        .select(
          "id, condominium_id, name, username, access_expires_at, home_portaria_id, current_portaria_id, access_revoked_at",
        )
        .eq("auth_user_id", user.id)
        .eq("active", true)
        .maybeSingle();

      if (!active) return;
      if (porterError) {
        setPageError(`Não foi possível carregar o acesso do porteiro. ${porterError.message}`);
        setLoading(false);
        return;
      }
      if (!porterData) {
        setPageError("Esta conta não tem acesso ativo. Peça ao Super Admin para verificar o cadastro.");
        setLoading(false);
        return;
      }
      if (
        porterData.access_expires_at &&
        new Date(porterData.access_expires_at).getTime() <= Date.now()
      ) {
        setPageError("O prazo de acesso desta conta expirou. Procure o Super Admin.");
        setLoading(false);
        return;
      }

      if (porterData.access_revoked_at) {
        setPageError(
          "O acesso deste porteiro foi revogado. Procure o síndico ou o Super Admin.",
        );
        setLoading(false);
        return;
      }

      setAccount(porterData);
      const portariaIds = [
        porterData.current_portaria_id,
        porterData.home_portaria_id,
      ].filter((id): id is string => Boolean(id));
      const [condominiumResult, portariasResult] = await Promise.all([
        supabase
          .from("condominiums")
          .select(
            "id, name, block_count, cep, street, address_number, status, access_expires_at, operation_mode",
          )
          .eq("id", porterData.condominium_id)
          .maybeSingle(),
        supabase
          .from("portarias")
          .select("id, condominium_id, block_id, name, active")
          .in("id", portariaIds),
      ]);

      if (!active) return;
      const setupError = condominiumResult.error ?? portariasResult.error;
      if (setupError) {
        setPageError(setupError.message);
        setLoading(false);
        return;
      }
      if (!condominiumResult.data) {
        setPageError("Condomínio não encontrado.");
        setLoading(false);
        return;
      }

      const portarias = (portariasResult.data ?? []) as Portaria[];
      const activePortaria =
        portarias.find((portaria) => portaria.id === porterData.current_portaria_id) ??
        null;
      const originPortaria =
        portarias.find((portaria) => portaria.id === porterData.home_portaria_id) ??
        null;
      setCurrentPortaria(activePortaria);
      setHomePortaria(originPortaria);
      setSelectedBlockId(activePortaria?.block_id ?? "");
      portariaSignatureRef.current = portariaSignature(
        porterData.current_portaria_id,
        porterData.home_portaria_id,
      );

      // Com o acesso bloqueado a RLS não devolve blocos/unidades; mesmo assim o
      // porteiro precisa ver a tela inicial com o aviso de suporte.
      if (condominiumAccessExpired(condominiumResult.data)) {
        accessBlockedRef.current = true;
        setCondominium(condominiumResult.data);
        setCondominiumAccessBlocked(true);
        const homeUrl = new URL(window.location.href);
        homeUrl.searchParams.delete("view");
        homeUrl.searchParams.delete("collect");
        window.history.replaceState({ porterView: "home" }, "", homeUrl);
        setActiveView("home");
        setBlocks([]);
        setUnits([]);
        setLoading(false);
        return;
      }

      if (
        !activePortaria ||
        !activePortaria.active ||
        activePortaria.condominium_id !== porterData.condominium_id
      ) {
        setPageError(
          "Nenhuma portaria ativa está vinculada a esta conta. Procure o síndico ou o Super Admin.",
        );
        setLoading(false);
        return;
      }
      const portariaBlockId = activePortaria.block_id;
      const includeBlockless = allowsBlocklessUnits(
        condominiumResult.data.operation_mode,
        condominiumResult.data.block_count,
      );

      const [blocksResult, unitsResult] = await Promise.all([
        supabase
          .from("blocks")
          .select("id, name")
          .eq("condominium_id", porterData.condominium_id)
          .order("name"),
        supabase
          .from("units")
          .select("id, unit_number, block_id")
          .eq("condominium_id", porterData.condominium_id)
          .eq("status", "active")
          .order("unit_number"),
      ]);

      if (!active) return;
      const loadError = blocksResult.error ?? unitsResult.error;
      if (loadError) {
        setPageError(loadError.message);
        setLoading(false);
        return;
      }
      const allowedUnits = portariaBlockId
        ? (unitsResult.data ?? []).filter(
            (unit) =>
              unit.block_id === portariaBlockId ||
              (includeBlockless && unit.block_id === null),
          )
        : unitsResult.data ?? [];
      accessBlockedRef.current = false;
      setCondominium(condominiumResult.data);
      setBlocks(blocksResult.data ?? []);
      setUnits(allowedUnits);

      // A abertura do app precisa só da contagem. A lista completa de pendências
      // é carregada quando o porteiro entra em "Na portaria" ou no caderno.
      let pendingCountQuery = supabase
        .from("packages")
        .select("id", { count: "exact", head: true })
        .eq("condominium_id", porterData.condominium_id)
        .eq("status", "received");
      if (portariaBlockId) {
        pendingCountQuery = includeBlockless
          ? pendingCountQuery.or(
              `block_id.eq.${portariaBlockId},block_id.is.null`,
            )
          : pendingCountQuery.eq("block_id", portariaBlockId);
      }
      const [pendingCountResult, residentDirectoryResult] = await Promise.all([
        pendingCountQuery,
        supabase.from("unit_residents").select("unit_id, name, whatsapp"),
      ]);

      if (!active) return;
      if (pendingCountResult.error) {
        setPageError(pendingCountResult.error.message);
      } else {
        pendingLoadedRef.current = false;
        setPendingPackages([]);
        setPendingCount(pendingCountResult.count ?? 0);
      }
      if (residentDirectoryResult.error) {
        setPageError(
          `Não foi possível carregar os moradores autorizados. ${residentDirectoryResult.error.message}`,
        );
      } else {
        const allowedUnitIds = new Set(allowedUnits.map((unit) => unit.id));
        setAuthorizedResidents(
          (residentDirectoryResult.data ?? []).filter((resident) =>
            allowedUnitIds.has(resident.unit_id),
          ),
        );
      }

      if (!draftReady.current) {
        const draft = await loadReceptionDraft(porterData.condominium_id);
        if (draft) await restoreDraft(draft);
        else draftReady.current = true;
      }
      setLoading(false);
    }

    void loadPorter().catch((error: unknown) => {
      if (!active) return;
      setPageError(error instanceof Error ? error.message : "Falha inesperada.");
      setLoading(false);
    });

    return () => {
      active = false;
    };
  }, [user]);

  // Voltar à aba (ou ao app) precisa refletir uma troca de portaria feita pelo
  // síndico sem exigir F5. A assinatura evita consultas e remontagens repetidas;
  // loadingRef impede que esta recarga corra no meio da carga inicial.
  useEffect(() => {
    if (!user) return;
    const userId = user.id;
    let active = true;

    async function refreshCurrentPortaria() {
      if (!active || loadingRef.current || refreshPortariaInFlight.current) return;
      refreshPortariaInFlight.current = true;
      try {
        const { data: porterData, error: porterError } = await supabase
          .from("porter_accounts")
          .select("id, current_portaria_id, home_portaria_id")
          .eq("auth_user_id", userId)
          .eq("active", true)
          .maybeSingle();
        if (!active || porterError || !porterData) return;

        const signature = portariaSignature(
          porterData.current_portaria_id,
          porterData.home_portaria_id,
        );
        if (signature === portariaSignatureRef.current) return;

        const portariaIds = [
          porterData.current_portaria_id,
          porterData.home_portaria_id,
        ].filter((id): id is string => Boolean(id));
        const { data: portarias, error: portariasError } = portariaIds.length
          ? await supabase
              .from("portarias")
              .select("id, condominium_id, block_id, name, active")
              .in("id", portariaIds)
          : { data: [], error: null };
        if (!active || portariasError) return;

        const rows = (portarias ?? []) as Portaria[];
        const nextCurrent =
          rows.find((portaria) => portaria.id === porterData.current_portaria_id) ??
          null;
        const nextHome =
          rows.find((portaria) => portaria.id === porterData.home_portaria_id) ??
          null;

        portariaSignatureRef.current = signature;
        setAccount((current) =>
          current
            ? {
                ...current,
                current_portaria_id: porterData.current_portaria_id,
                home_portaria_id: porterData.home_portaria_id,
              }
            : current,
        );
        setCurrentPortaria(nextCurrent);
        setHomePortaria(nextHome);
        setSelectedBlockId(nextCurrent?.block_id ?? "");
        setPortariaViewToken((token) => token + 1);

        const ctx = gatehouseContextRef.current;
        if (
          !nextCurrent ||
          !nextCurrent.active ||
          (ctx.condominiumId && nextCurrent.condominium_id !== ctx.condominiumId)
        ) {
          setPageError(
            "Nenhuma portaria ativa está vinculada a esta conta. Procure o síndico ou o Super Admin.",
          );
          setUnits([]);
          pendingLoadedRef.current = false;
          setPendingPackages([]);
          setPendingCount(0);
          setAuthorizedResidents([]);
          return;
        }

        if (!ctx.accessBlocked) {
          setPageError("");
          await reloadScopedDataRef.current(nextCurrent);
        }
      } finally {
        refreshPortariaInFlight.current = false;
      }
    }

    function handleVisibilityChange() {
      if (document.visibilityState === "visible") void refreshCurrentPortaria();
    }
    function handleFocus() {
      void refreshCurrentPortaria();
    }

    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("focus", handleFocus);
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("focus", handleFocus);
    };
  }, [user]);

  // Salva o rascunho no aparelho para que trocar de app ou perder a conexão
  // não desfaca o que o porteiro já preencheu. A gravação é debounced e
  // silenciosa: se o storage falhar, o fluxo continua normalmente.
  useEffect(() => {
    if (!draftReady.current) return;
    const timer = window.setTimeout(() => {
      void buildDraftRef.current().then((draft) => {
        if (!draft) return;
        if (!hasReceptionDraftContent(draft)) {
          return clearReceptionDraft(draft.condominiumId);
        }
        return saveReceptionDraft(draft);
      });
    }, 400);
    return () => window.clearTimeout(timer);
  }, [
    account,
    activeView,
    file,
    unitId,
    unitCandidates,
    recipientName,
    recipientNameDetected,
    recipientIsResident,
    company,
    deliveryPerson,
    trackingCode,
    trackingCodeDetected,
    addressVerification,
    lastLabelRead,
    ocrMessage,
    mismatchAcknowledged,
    notifyOnReceive,
    duplicateWarning,
    isDamaged,
    damageFile,
    collectionBaseId,
    collectionSelectionOverride,
    collectionName,
    porterConfirmed,
    hasSignature,
  ]);

  // Recarrega só o escopo da portaria em serviço. Usado quando o síndico troca
  // o plantão enquanto a aba estava em segundo plano: unidades, pendências,
  // moradores autorizados e filtro do caderno mudam sempre juntos.
  async function reloadScopedData(portaria: Portaria | null) {
    const ctx = gatehouseContextRef.current;
    if (!ctx.condominiumId || ctx.accessBlocked) return;
    const blockId = portaria?.block_id ?? null;

    const unitsResult = await supabase
      .from("units")
      .select("id, unit_number, block_id")
      .eq("condominium_id", ctx.condominiumId)
      .eq("status", "active")
      .order("unit_number");
    if (unitsResult.error) {
      setPageError(unitsResult.error.message);
      return;
    }
    const allowedUnits = blockId
      ? (unitsResult.data ?? []).filter(
          (unit) =>
            unit.block_id === blockId ||
            (ctx.includeBlockless && unit.block_id === null),
        )
      : unitsResult.data ?? [];

    let pendingQuery = supabase
      .from("packages")
      .select(packageFields)
      .eq("condominium_id", ctx.condominiumId)
      .eq("status", "received");
    if (blockId) {
      pendingQuery = ctx.includeBlockless
        ? pendingQuery.or(`block_id.eq.${blockId},block_id.is.null`)
        : pendingQuery.eq("block_id", blockId);
    }
    const [pendingResult, residentsResult] = await Promise.all([
      pendingQuery.order("received_at", { ascending: false }),
      supabase.from("unit_residents").select("unit_id, name, whatsapp"),
    ]);
    const loadError = pendingResult.error ?? residentsResult.error;
    if (loadError) {
      setPageError(loadError.message);
      return;
    }
    const allowedUnitIds = new Set(allowedUnits.map((unit) => unit.id));
    setUnits(allowedUnits);
    pendingLoadedRef.current = true;
    setPendingPackages(pendingResult.data ?? []);
    setPendingCount(pendingResult.data?.length ?? 0);
    setAuthorizedResidents(
      (residentsResult.data ?? []).filter((resident) =>
        allowedUnitIds.has(resident.unit_id),
      ),
    );
  }
  useEffect(() => {
    reloadScopedDataRef.current = reloadScopedData;
  });

  async function reloadPackages() {
    if (!account) return;
    let pendingQuery = supabase
      .from("packages")
      .select(packageFields)
      .eq("condominium_id", account.condominium_id)
      .eq("status", "received");
    if (currentBlockId) {
      pendingQuery = includeBlocklessUnits
        ? pendingQuery.or(`block_id.eq.${currentBlockId},block_id.is.null`)
        : pendingQuery.eq("block_id", currentBlockId);
    }
    const pendingPackagesResult = await pendingQuery.order("received_at", {
      ascending: false,
    });
    if (pendingPackagesResult.error) {
      setPageError(pendingPackagesResult.error.message);
      return;
    }
    pendingLoadedRef.current = true;
    setPendingPackages(pendingPackagesResult.data ?? []);
    setPendingCount(pendingPackagesResult.data?.length ?? 0);
  }

  const ensurePendingPackages = useCallback(async () => {
    if (!account || pendingLoadedRef.current || condominiumAccessBlocked) return;
    let pendingQuery = supabase
      .from("packages")
      .select(packageFields)
      .eq("condominium_id", account.condominium_id)
      .eq("status", "received");
    if (currentBlockId) {
      pendingQuery = includeBlocklessUnits
        ? pendingQuery.or(`block_id.eq.${currentBlockId},block_id.is.null`)
        : pendingQuery.eq("block_id", currentBlockId);
    }
    const { data, error } = await pendingQuery.order("received_at", {
      ascending: false,
    });
    if (error) {
      setPageError(error.message);
      return;
    }
    pendingLoadedRef.current = true;
    setPendingPackages(data ?? []);
    setPendingCount(data?.length ?? 0);
  }, [account, condominiumAccessBlocked, currentBlockId, includeBlocklessUnits]);

  useEffect(() => {
    if (account && activeView !== "home") void ensurePendingPackages();
  }, [account, activeView, ensurePendingPackages]);

  function handleUnitSearchChange(value: string) {
    unitDetailsRequest.current += 1;
    setUnitSearchQuery(value);
    setSearchedUnitId("");
    setUnitResidents([]);
    setUnitPackages([]);
    setUnitPending([]);
    setUnitTotal(0);
    setUnitPage(1);
    setUnitSearchPage(1);
    setUnitDetailsError("");
    setIsLoadingUnitDetails(false);
  }

  function navigateToView(view: PorterView, replace = false) {
    if (condominiumAccessBlocked && view !== "home") {
      setSupportNoticeOpen(true);
      return;
    }
    if (view === activeView) return;
    const url = new URL(window.location.href);
    if (view === "home") {
      url.searchParams.delete("view");
    } else {
      url.searchParams.set("view", view);
    }
    url.searchParams.delete("collect");

    const state = window.history.state;
    const nextState =
      state && typeof state === "object"
        ? { ...state, porterView: view }
        : { porterView: view };
    if (replace) {
      window.history.replaceState(nextState, "", url);
    } else {
      window.history.pushState(nextState, "", url);
      if (view !== "home") hasInternalHistory.current = true;
    }
    setActiveView(view);
    if (view === "pending") setPendingPage(1);
  }

  function returnToHome() {
    if (hasInternalHistory.current) {
      hasInternalHistory.current = false;
      window.history.back();
      return;
    }
    navigateToView("home", true);
  }

  function openCollection(packageRecord: PackageRecord) {
    if (condominiumAccessBlocked) {
      setSupportNoticeOpen(true);
      return;
    }
    const candidates = pendingPackages.filter(
      (item) =>
        item.unit_number === packageRecord.unit_number &&
        (item.block_name ?? "") === (packageRecord.block_name ?? ""),
    );
    const ids = candidates.map((item) => item.id);
    const url = new URL(window.location.href);
    url.searchParams.set("view", "pending");
    url.searchParams.set("collect", packageRecord.id);
    window.history.pushState(
      { porterView: "pending", collectionBaseId: packageRecord.id },
      "",
      url,
    );
    setActiveView("pending");
    setPendingPage(1);
    setCollectionBaseId(packageRecord.id);
    setCollectionSelectionOverride(ids);
    setCollectionName(packageRecord.resident_name ?? "");
  }

  function canUseInAppCamera() {
    return (
      window.isSecureContext &&
      typeof navigator.mediaDevices?.getUserMedia === "function"
    );
  }

  /**
   * Preferimos a câmera do app: a aba continua em primeiro plano e o quadro já
   * sai reduzido, sem arquivo de 12/50 MP. Se o aparelho não permitir, o
   * caminho antigo (câmera do sistema) continua valendo.
   */
  function openCamera() {
    if (condominiumAccessBlocked) {
      setSupportNoticeOpen(true);
      return;
    }
    setPageError("");
    cameraTarget.current = "single";
    if (canUseInAppCamera()) {
      setCameraOpen(true);
      return;
    }
    imageInput.current?.click();
  }

  function handleCameraFallback(message: string) {
    setCameraOpen(false);
    setPageError(message);
    if (cameraTarget.current === "burst") burstInput.current?.click();
    else imageInput.current?.click();
  }

  function handleCameraCapture(file: File) {
    const target = cameraTarget.current;
    setCameraOpen(false);
    if (target === "burst") void processBurstPhoto(file);
    else void processPhoto(file);
  }

  async function showUnitDetails(unit: Unit) {
    if (condominiumAccessBlocked) {
      setSupportNoticeOpen(true);
      return;
    }
    const requestId = ++unitDetailsRequest.current;
    if (!account) return;
    setUnitSearchQuery(unit.unit_number);
    setSearchedUnitId(unit.id);
    setUnitResidents([]);
    setUnitPackages([]);
    setUnitPending([]);
    setUnitTotal(0);
    setUnitPage(1);
    setUnitDetailsError("");
    setIsLoadingUnitDetails(true);

    try {
      let unitPendingQuery = supabase
        .from("packages")
        .select(packageFields)
        .eq("unit_id", unit.id)
        .eq("status", "received");
      if (currentBlockId) {
        unitPendingQuery = includeBlocklessUnits
          ? unitPendingQuery.or(`block_id.eq.${currentBlockId},block_id.is.null`)
          : unitPendingQuery.eq("block_id", currentBlockId);
      }
      const [residentsResult, packagesResult, pendingResult] =
        await Promise.all([
          supabase
            .from("unit_residents")
            .select("id, name, whatsapp")
            .eq("unit_id", unit.id)
            .order("created_at"),
          fetchPackageRecords({
            condominiumId: account.condominium_id,
            unitId: unit.id,
            filters: { blockId: currentBlockId },
            page: 1,
          }),
          unitPendingQuery.order("received_at", { ascending: false }),
        ]);

      if (requestId !== unitDetailsRequest.current) return;
      const loadError = residentsResult.error ?? pendingResult.error;
      if (loadError) {
        setUnitDetailsError(
          `Não foi possível carregar os dados do apartamento. ${loadError.message}`,
        );
        return;
      }

      setUnitResidents(residentsResult.data ?? []);
      setUnitPackages(packagesResult.items as PackageRecord[]);
      setUnitTotal(packagesResult.total);
      setUnitPending(pendingResult.data ?? []);
    } catch (error) {
      if (requestId !== unitDetailsRequest.current) return;
      setUnitDetailsError(
        error instanceof Error
          ? `Não foi possível carregar os dados do apartamento. ${error.message}`
          : "Não foi possível carregar os dados do apartamento.",
      );
    } finally {
      if (requestId === unitDetailsRequest.current) {
        setIsLoadingUnitDetails(false);
      }
    }
  }

  useEffect(() => {
    if (!account || !searchedUnitId || unitPage < 2) return;
    let active = true;
    void (async () => {
      setIsLoadingUnitDetails(true);
      try {
        const result = await fetchPackageRecords({
          condominiumId: account.condominium_id,
          unitId: searchedUnitId,
          filters: { blockId: currentBlockId },
          page: unitPage,
        });
        if (!active) return;
        setUnitPackages(result.items as PackageRecord[]);
        setUnitTotal(result.total);
      } catch (error) {
        if (!active) return;
        setUnitDetailsError(
          error instanceof Error ? error.message : "Não foi possível carregar.",
        );
      } finally {
        if (active) setIsLoadingUnitDetails(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [account, searchedUnitId, unitPage, currentBlockId]);

  async function loadRecordSignature(packageId: string) {
    if (Object.prototype.hasOwnProperty.call(signatureCache, packageId)) return;
    try {
      const signature = await fetchPackageSignature(packageId);
      setSignatureCache((current) => ({ ...current, [packageId]: signature }));
    } catch (error) {
      setPageError(
        error instanceof Error
          ? `Não foi possível carregar a assinatura. ${error.message}`
          : "Não foi possível carregar a assinatura.",
      );
    }
  }

  function handleUnitSearchSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const query = unitSearchQuery.trim().toLocaleLowerCase("pt-BR");
    if (!query) return;

    const exactMatches = units.filter(
      (unit) => unit.unit_number.toLocaleLowerCase("pt-BR") === query,
    );
    const matches = exactMatches.length
      ? exactMatches
      : units.filter((unit) =>
          unit.unit_number.toLocaleLowerCase("pt-BR").includes(query),
        );
    if (matches.length === 1) {
      void showUnitDetails(matches[0]);
    }
  }

  function packageWhatsappLink(
    whatsapp: string,
    unitLabel: string,
    recipient: string,
    trackingCode: string,
    company?: string,
  ) {
    return buildWhatsappLink({
      condominiumName: condominium?.name ?? "condomínio",
      whatsapp,
      unitLabel,
      recipient,
      porterName: account?.name ?? "",
      company,
      trackingCode,
      receivedAt: new Date(),
    });
  }

  function resetReceptionFields() {
    setPageError("");
    setSuccessMessage("");
    setOcrMessage("");
    setUnitCandidates([]);
    setUnitId("");
    setReadUnitNumber("");
    setCompany("");
    setTrackingCode("");
    setTrackingCodeDetected(false);
    setRecipientName("");
    setRecipientNameDetected(false);
    setRecipientIsResident(false);
    setAddressVerification(null);
    setLastLabelRead(null);
    setMismatchAcknowledged(false);
    setDuplicateWarning("");
    setNotificationMessage("");
    setNotificationLink("");
    setNotifyOnReceive(true);
    // Campos da retirada também precisam zerar: se sobrarem, o autosave
    // recria um rascunho e o aviso "Continue de onde parou" volta sozinho.
    setCollectionBaseId("");
    setCollectionSelectionOverride(null);
    setCollectionName("");
    setPorterConfirmed(false);
    setHasSignature(false);
    restoredSignature.current = "";
    allowDuplicate.current = false;
  }

  function applyDraftToForm(draft: PackageDraft, preview: string) {
    const readBlockId = availableBlocks.some((block) => block.id === draft.blockId)
      ? (draft.blockId as string)
      : draft.unitCandidates.find((unit) => unit.id === draft.unitId)
          ?.block_id ?? "";
    if (readBlockId) setSelectedBlockId(readBlockId);
    const resolvedDraft: PackageDraft = readBlockId
      ? { ...draft, blockId: readBlockId }
      : draft;
    setFile(draft.file);
    setPreviewUrl(preview);
    setUnitCandidates(draft.unitCandidates);
    setUnitId(resolveDraftUnitId(resolvedDraft));
    setReadUnitNumber(draft.readUnitNumber ?? "");
    setDeliveryPerson(draft.deliveryPerson || lastDeliveryPerson);
    setCompany(draft.company);
    setTrackingCode(draft.trackingCode);
    setTrackingCodeDetected(Boolean(draft.trackingCode));
    setRecipientName(draft.recipientName);
    setRecipientNameDetected(Boolean(draft.recipientName));
    setRecipientIsResident(draft.recipientIsResident);
    setAddressVerification(draft.addressVerification);
    setLastLabelRead(draft.labelRead);
    setOcrMessage(draft.ocrMessage);
    setMismatchAcknowledged(false);
    setDuplicateWarning("");
  }

  async function buildCurrentDraft(): Promise<ReceptionDraft | null> {
    if (!account) return null;
    const params = new URLSearchParams(window.location.search);
    const rawView = params.get("view");
    const view: DraftView =
      rawView === "ledger" || rawView === "pending" || rawView === "home"
        ? rawView
        : activeView;
    return {
      savedAt: Date.now(),
      condominiumId: account.condominium_id,
      activeView: view,
      // O File já é um Blob: o IndexedDB grava direto, sem passar por base64.
      labelPhoto: file ?? "",
      unitId,
      unitCandidates: unitCandidates as DraftUnit[],
      readUnitNumber,
      selectedBlockId,
      recipientName,
      recipientNameDetected,
      recipientIsResident,
      company,
      deliveryPerson,
      trackingCode,
      trackingCodeDetected,
      addressVerification,
      lastLabelRead,
      ocrMessage,
      mismatchAcknowledged,
      notifyOnReceive,
      duplicateWarning,
      isDamaged,
      damagePhoto: damageFile ?? "",
      collectionBaseId,
      collectionSelectionOverride,
      collectionName,
      porterConfirmed,
      hasSignature,
      signature:
        hasSignature && signatureCanvas.current
          ? signatureDataUrl(signatureCanvas.current)
          : "",
    };
  }
  useEffect(() => {
    buildDraftRef.current = buildCurrentDraft;
  });

  async function restoreDraft(draft: ReceptionDraft) {
    if (!hasReceptionDraftContent(draft)) {
      // Rascunho vazio deixado pelo autosave anterior: nada para retomar.
      await clearReceptionDraft(draft.condominiumId);
      draftReady.current = true;
      return;
    }
    const params = new URLSearchParams(window.location.search);
    const rawView = params.get("view");
    setActiveView(
      rawView === "ledger" || rawView === "pending" || rawView === "home"
        ? rawView
        : draft.activeView,
    );
    setUnitCandidates(
      (draft.unitCandidates ?? []) as unknown as Unit[],
    );
    setUnitId(draft.unitId);
    setReadUnitNumber(draft.readUnitNumber ?? "");
    setSelectedBlockId(draft.selectedBlockId || currentBlockId || "");
    setRecipientName(draft.recipientName);
    setRecipientNameDetected(draft.recipientNameDetected);
    setRecipientIsResident(draft.recipientIsResident);
    setCompany(draft.company);
    setDeliveryPerson(draft.deliveryPerson);
    setTrackingCode(draft.trackingCode);
    setTrackingCodeDetected(draft.trackingCodeDetected);
    setAddressVerification(draft.addressVerification);
    setLastLabelRead(draft.lastLabelRead);
    setOcrMessage(draft.ocrMessage);
    setMismatchAcknowledged(draft.mismatchAcknowledged);
    setNotifyOnReceive(draft.notifyOnReceive);
    setDuplicateWarning(draft.duplicateWarning);
    setIsDamaged(draft.isDamaged);
    setCollectionBaseId(params.get("collect") ?? draft.collectionBaseId);
    setCollectionSelectionOverride(draft.collectionSelectionOverride ?? null);
    setCollectionName(draft.collectionName);
    setPorterConfirmed(draft.porterConfirmed);
    setHasSignature(draft.hasSignature);
    restoredSignature.current = draft.signature ?? "";

    if (draft.labelPhoto) {
      try {
        setFile(await draftPhotoToFile(draft.labelPhoto, "etiqueta.jpg"));
        setPreviewUrl(
          typeof draft.labelPhoto === "string"
            ? draft.labelPhoto
            : URL.createObjectURL(draft.labelPhoto),
        );
      } catch {
        // Sem foto não há prévia, mas os campos preenchidos são preservados.
      }
    }
    if (draft.damagePhoto) {
      try {
        setDamageFile(await draftPhotoToFile(draft.damagePhoto, "avaria.jpg"));
        setDamagePreviewUrl(
          typeof draft.damagePhoto === "string"
            ? draft.damagePhoto
            : URL.createObjectURL(draft.damagePhoto),
        );
      } catch {
        // A foto da avaria pode ser refeita sem perder o restante.
      }
    }
    draftReady.current = true;
  }

  function rememberDeliveryPerson(value: string) {
    if (!account || !value) return;
    setSavedDeliveryPersonRevision((current) => current + 1);
    try {
      window.sessionStorage.setItem(
        deliveryPersonStorageKey(account.condominium_id),
        value,
      );
    } catch {
      // Sessão sem storage: só não memoriza o entregador.
    }
  }

  function handlePhotoChange(event: ChangeEvent<HTMLInputElement>) {
    const image = event.target.files?.[0] ?? null;
    event.target.value = "";
    void processPhoto(image);
  }

  /**
   * Grava a foto no rascunho antes de iniciar a leitura. Se o Android matar o
   * PWA durante o OCR, o porteiro reabre o app e a etiqueta continua ali.
   */
  async function saveEarlyPhotoDraft(photo: File) {
    if (!account) return;
    const draft = await buildCurrentDraft();
    if (!draft) return;
    draft.labelPhoto = photo;
    draft.unitId = "";
    draft.unitCandidates = [];
    draft.recipientName = "";
    draft.recipientNameDetected = false;
    draft.recipientIsResident = false;
    draft.company = "";
    draft.trackingCode = "";
    draft.trackingCodeDetected = false;
    draft.addressVerification = null;
    draft.lastLabelRead = null;
    draft.ocrMessage = "Foto guardada neste aparelho. Lendo a etiqueta...";
    draft.mismatchAcknowledged = false;
    draft.duplicateWarning = "";
    draft.notifyOnReceive = false;
    draft.isDamaged = false;
    draft.damagePhoto = "";
    await saveReceptionDraft(draft);
  }

  async function processPhoto(image: File | null) {
    resetReceptionFields();
    setFile(null);
    clearPreviewUrl();
    setDeliveryPerson(lastDeliveryPerson);

    if (!image) return;
    if (!acceptedImageTypes.has(image.type)) {
      setPageError("A foto precisa ser JPG, PNG ou WEBP.");
      return;
    }
    if (image.size > maximumImageSize) {
      setPageError("A foto precisa ter no máximo 10 MB.");
      return;
    }
    if (!account || !condominium) return;

    const requestId = ++readRequestId.current;
    readLogStart.current = monotonicNow();
    setReadLog([]);
    setIsReading(true);
    setOcrMessage("Preparando a foto para leitura...");
    logRead("foto recebida");

    let compressed: Awaited<ReturnType<typeof compressPackagePhoto>>;
    try {
      logRead(`foto original: ${Math.round(image.size / 1024)} KB`);
      compressed = await compressPackagePhoto(image);
      logRead(
        `preparada ${compressed.width}×${compressed.height} · ${Math.round(
          compressed.file.size / 1024,
        )} KB para envio`,
      );
    } catch (error) {
      if (requestId === readRequestId.current) {
        setIsReading(false);
        const message = friendlyError(
          error,
          "Não foi possível preparar a foto. Tente novamente.",
        );
        setPageError(message);
        if (isDeviceResourceError(error)) {
          clearPreviewUrl();
          setFile(null);
        }
      }
      return;
    }
    if (requestId !== readRequestId.current) return;

    void saveEarlyPhotoDraft(compressed.file).catch(() => {});

    try {
      const draft = await readLabelFromPhoto(
        image,
        {
          condominium,
          units,
          blocks,
          residents: authorizedResidents,
          currentBlockId,
          onProgress: (message) => {
            if (requestId === readRequestId.current) {
              setOcrMessage(message);
              logRead(message);
            }
          },
          onSample: collectLabelSampleInBackground,
          onLog: logRead,
        },
        { compressed },
      );
      if (requestId !== readRequestId.current) return;
      applyDraftToForm(draft, URL.createObjectURL(draft.file));
      logRead("leitura concluída");
      if (isDeviceResourceError(draft.labelRead?.error)) {
        setPageError(friendlyError(draft.labelRead?.error, ""));
        clearPreviewUrl();
        setFile(null);
      }
    } catch (error) {
      if (requestId !== readRequestId.current) return;
      const message = friendlyError(
        error,
        "Não foi possível processar a foto. Tente novamente.",
      );
      setPageError(message);
      if (isDeviceResourceError(error)) {
        clearPreviewUrl();
        setFile(null);
      }
      setAddressVerification({
        status: "unknown",
        message: defaultAddressMessage("unknown"),
      });
      setOcrMessage(message);
      logRead(message);
    } finally {
      if (requestId === readRequestId.current) setIsReading(false);
    }
  }

  async function handleReceive(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!user || !account || !condominium || !file || !selectedUnit) return;
    if (!recipientName.trim()) {
      setPageError("Confira ou informe o nome do destinatário da etiqueta.");
      return;
    }
    if (addressVerification?.status === "mismatch" && !mismatchAcknowledged) {
      setPageError(
        "A etiqueta indica outro endereço. Confira fisicamente a etiqueta e marque a confirmação antes de registrar.",
      );
      return;
    }
    if (isDamaged && !damageFile) {
      setPageError("Tire a foto do volume avariado antes de confirmar.");
      return;
    }

    setPageError("");
    setSuccessMessage("");
    setNotificationMessage("");
    setNotificationLink("");
    setDuplicateWarning("");

    const draft: PackageDraft = {
      source: file,
      file,
      unitId: selectedUnit.id,
      unitCandidates,
      recipientName,
      recipientIsResident,
      company,
      deliveryPerson,
      trackingCode,
      addressVerification:
        addressVerification ??
        {
          status: "unknown" as const,
          message: defaultAddressMessage("unknown"),
        },
      labelRead: lastLabelRead,
      ocrMessage,
    };

    setIsSaving(true);
    // O checkbox pode ser desligado pelo reset abaixo; guardamos a decisão
    // feita no momento em que o porteiro confirmou o recebimento do entregador.
    const shouldNotify = notifyOnReceive;
    try {
      const result = await persistPackage(draft, {
        userId: user.id,
        condominiumId: account.condominium_id,
        unit: selectedUnit,
        company,
        deliveryPerson,
        allowDuplicate: allowDuplicate.current,
        isDamaged,
        damageFile,
      });

      rememberDeliveryPerson(deliveryPerson.trim());
      if (account) void clearReceptionDraft(account.condominium_id);

      const unitNumber = selectedUnit.unit_number;
      const trimmedDeliveryPerson = deliveryPerson.trim();
      resetReceptionFields();
      clearPreviewUrl();
      setFile(null);
      setDeliveryPerson(trimmedDeliveryPerson || lastDeliveryPerson);
      setSuccessMessage(
        `Encomenda registrada para o apartamento ${unitNumber}.`,
      );
      // notifyPackage já recarrega a lista; evitar um segundo fetch seguido.
      if (shouldNotify && result.id) await notifyPackage(result.id, true);
      else await reloadPackages();
    } catch (error) {
      if (error instanceof DuplicatePackageError) {
        setDuplicateWarning(error.message);
      } else {
        setPageError(
          error instanceof Error
            ? `Não foi possível registrar a encomenda. ${error.message}`
            : "Não foi possível registrar a encomenda.",
        );
      }
    } finally {
      setIsSaving(false);
    }
  }

  function commitBulkItems(next: BulkItem[]) {
    bulkItemsRef.current = next;
    setBulkItems(next);
  }

  function patchBulkItem(id: string, patch: Partial<BulkItem>) {
    commitBulkItems(
      bulkItemsRef.current.map((item) =>
        item.id === id ? { ...item, ...patch } : item,
      ),
    );
  }

  function bulkItemReasons(item: BulkItem) {
    const draft = item.draft;
    if (!draft) return ["leitura da etiqueta"];
    return bulkReviewReasons({
      unitId: draft.unitId,
      unitExists: units.some((unit) => unit.id === draft.unitId),
      deliveryPerson: draft.deliveryPerson,
      addressStatus: draft.addressVerification.status,
      addressAcknowledged: bulkAddressAttested,
      duplicate: Boolean(item.duplicate || item.duplicateInQueue),
      allowDuplicate: item.allowDuplicate,
    });
  }

  function recomputeQueueDuplicates() {
    const reviewItems = bulkItemsRef.current.filter(
      (item) => item.status === "review" && item.draft,
    );
    const duplicated = duplicateTrackingIds(
      reviewItems.map((item) => ({
        id: item.id,
        trackingCode: item.draft?.trackingCode,
      })),
    );
    commitBulkItems(
      bulkItemsRef.current.map((item) => ({
        ...item,
        duplicateInQueue: duplicated.has(item.id),
      })),
    );
  }

  /** Enter no apartamento leva o foco para a próxima foto em revisão. */
  function focusNextBulkUnit(currentId: string) {
    const reviewItems = bulkItemsRef.current.filter(
      (item) => item.status === "review" && item.draft,
    );
    const index = reviewItems.findIndex((item) => item.id === currentId);
    const next = reviewItems[index + 1];
    if (!next) return;
    requestAnimationFrame(() => {
      document
        .querySelector<HTMLInputElement>(`[data-bulk-unit="${next.id}"]`)
        ?.focus();
    });
  }

  /** Solta a foto original e a miniatura depois que o item foi gravado. */
  function releaseBulkItemFiles(id: string) {
    const item = bulkItemsRef.current.find((candidate) => candidate.id === id);
    if (item?.previewUrl) {
      URL.revokeObjectURL(item.previewUrl);
      bulkPreviewUrls.current.delete(item.previewUrl);
    }
    patchBulkItem(id, { source: null, draft: null, previewUrl: "" });
  }

  // ---------------------------------------------------------------------------
  // Recebimento em rajada
  // ---------------------------------------------------------------------------

  function releaseBurstPreview() {
    if (burstPreviewUrl.startsWith("blob:")) {
      URL.revokeObjectURL(burstPreviewUrl);
    }
    setBurstPreviewUrl("");
  }

  /** Sai da foto atual sem salvar e volta ao botão de fotografar o próximo. */
  function discardBurstPhoto() {
    releaseBurstPreview();
    setBurstWork(null);
    setBurstStage("ready");
  }

  function updateBurstDraft(patch: Partial<PackageDraft>) {
    setBurstWork((current) =>
      current ? { ...current, draft: { ...current.draft, ...patch } } : current,
    );
  }

  function startBurstSession(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!burstDelivery.name.trim() && !burstDelivery.document.trim()) {
      setPageError("Informe o nome ou o documento do entregador.");
      return;
    }
    setPageError("");
    setBurstMessage("");
    setBurstBatchId(crypto.randomUUID());
    setBurstRecords([]);
    setBurstWork(null);
    setBurstSummary(null);
    setBurstStage("ready");
  }

  /** O clique do botão abre a câmera dentro do gesto do usuário. */
  function openBurstCamera() {
    setPageError("");
    cameraTarget.current = "burst";
    if (canUseInAppCamera()) {
      setCameraOpen(true);
      return;
    }
    burstInput.current?.click();
  }

  function handleBurstPhotoChange(event: ChangeEvent<HTMLInputElement>) {
    const image = event.target.files?.[0] ?? null;
    event.target.value = "";
    if (image) void processBurstPhoto(image);
  }

  async function processBurstPhoto(image: File) {
    if (!account || !condominium || burstBusy) return;
    setPageError("");
    setBurstMessage("");
    if (!acceptedImageTypes.has(image.type)) {
      setPageError("A foto precisa ser JPG, PNG ou WEBP.");
      setBurstStage("ready");
      return;
    }
    if (image.size > maximumImageSize) {
      setPageError("A foto precisa ter no máximo 10 MB.");
      setBurstStage("ready");
      return;
    }

    setBurstStage("reading");
    setBurstBusy(true);
    try {
      // Mesmo caminho do recebimento em lote: a própria leitura prepara a
      // imagem. Passar uma foto comprimida antes tornava a extração da rajada
      // menos confiável que a do recebimento manual.
      const readContext = {
        condominium,
        units,
        blocks,
        residents: authorizedResidents,
        currentBlockId,
        onProgress: (message: string) => setBurstMessage(message),
        onSample: collectLabelSampleInBackground,
        onLog: logRead,
        timeoutMs: 20000,
      };
      let draft = await readLabelFromPhoto(image, readContext);
      // A nuvem pode falhar por um instante. Uma segunda tentativa antes de
      // cair no leitor de código de barras evita perder apartamento e nome.
      if (
        draft.labelRead?.error &&
        !isDeviceResourceError(draft.labelRead.error)
      ) {
        setBurstMessage(
          "A leitura na nuvem não respondeu. Tentando novamente...",
        );
        draft = await readLabelFromPhoto(image, {
          ...readContext,
          timeoutMs: 30000,
        });
      }
      if (isDeviceResourceError(draft.labelRead?.error)) {
        setPageError(
          friendlyError(draft.labelRead?.error, "O aparelho não conseguiu processar a foto."),
        );
        setBurstStage("ready");
        return;
      }

      // O manual também usa os candidatos da leitura para desempatar o bloco
      // quando a IA identificou a unidade mas não o nome da torre.
      const readBlockId = availableBlocks.some(
        (block) => block.id === draft.blockId,
      )
        ? (draft.blockId as string)
        : draft.unitCandidates.find((unit) => unit.id === draft.unitId)
            ?.block_id ?? "";
      const resolved: PackageDraft = {
        ...draft,
        // A foto original é liberada: a miniatura e a leitura usam o JPEG.
        source: draft.file,
        blockId: readBlockId,
        unitId: resolveDraftUnitId(
          readBlockId ? { ...draft, blockId: readBlockId } : draft,
        ),
        deliveryPerson: burstSameDelivery ? burstDeliveryLabel(burstDelivery) : "",
      };

      const code = normalizeTrackingCode(resolved.trackingCode);
      let duplicated = false;
      if (code) {
        const { data } = await supabase.rpc("find_duplicate_package", {
          p_condominium_id: condominium.id,
          p_tracking_code: code,
        });
        duplicated =
          (data ?? []).length > 0 ||
          burstRecords.some(
            (record) => normalizeTrackingCode(record.trackingCode) === code,
          );
      }

      const unitExists = units.some((unit) => unit.id === resolved.unitId);
      const issues = burstIssues({
        address: resolved.addressVerification,
        addressAcknowledged: false,
        unitId: resolved.unitId,
        unitExists,
        readUnitNumber: resolved.readUnitNumber,
        trackingCode: resolved.trackingCode,
        duplicated,
        carrier: resolved.company,
        deliveryPerson: resolved.deliveryPerson,
      });

      releaseBurstPreview();
      setBurstPreviewUrl(URL.createObjectURL(resolved.file));

      // Quando a leitura trouxe todos os dados e só o endereço precisa de
      // conferência física, não há motivo para abrir o formulário inteiro.
      // O aceite continua explícito e a auditoria registra o status divergente.
      if (issues.length && issues.every((issue) => issue.code === "address")) {
        setBurstWork({
          draft: resolved,
          issues,
          suggestion: null,
          addressAcknowledged: false,
          duplicate: duplicated,
          duplicateAcknowledged: duplicated,
          savedId: null,
        });
        setBurstStage("acknowledge");
        return;
      }

      if (issues.length) {
        const suggestion = suggestBurstUnit({
          recipientName: resolved.recipientName,
          readUnitNumber: resolved.readUnitNumber,
          units,
          residents: authorizedResidents,
        });
        setBurstWork({
          draft: resolved,
          issues,
          suggestion,
          addressAcknowledged: false,
          duplicate: duplicated,
          duplicateAcknowledged: false,
          savedId: null,
        });
        setBurstStage("exception");
        return;
      }

      await persistBurst(resolved, false, duplicated);
    } catch (error) {
      const message = friendlyError(
        error,
        "Não foi possível ler a etiqueta. Tire outra foto.",
      );
      setPageError(message);
      if (isDeviceResourceError(error)) {
        releaseBurstPreview();
      }
      setBurstStage("ready");
    } finally {
      setBurstBusy(false);
    }
  }

  async function persistBurst(
    draft: PackageDraft,
    addressAcknowledged: boolean,
    duplicated: boolean,
  ) {
    if (!condominium || !user || !burstBatchId) {
      setPageError("Sessão de lote encerrada. Comece um novo recebimento.");
      return false;
    }
    const { data, error } = await supabase.rpc("create_burst_package", {
      p_condominium_id: condominium.id,
      p_unit_id: draft.unitId,
      p_receipt_path: null,
      p_sender: nullifEmpty(draft.company),
      p_delivery_person: draft.deliveryPerson.trim(),
      p_batch_id: burstBatchId,
      p_tracking_code: nullifEmpty(normalizeTrackingCode(draft.trackingCode)),
      p_resident_name: nullifEmpty(draft.recipientName),
      p_recipient_is_resident: draft.recipientIsResident,
      p_is_damaged: false,
      p_address_status: draft.addressVerification?.status ?? "unknown",
      p_duplicate_tracking: duplicated,
    });
    if (error || !data) {
      setPageError(
        friendlyError(error, "Não foi possível registrar a encomenda."),
      );
      return false;
    }

    const packageId = String(data);
    const { error: notificationError } = await supabase.rpc(
      "register_burst_package_notification",
      {
        p_package_id: packageId,
        p_batch_id: burstBatchId,
      },
    );

    const unit = units.find((candidate) => candidate.id === draft.unitId);
    const blockName = blocks.find(
      (candidate) => candidate.id === unit?.block_id,
    )?.name ?? null;
    const record: BurstRecord = {
      id: packageId,
      label: burstConfirmationLabel({
        blockName,
        unitNumber: unit?.unit_number ?? draft.readUnitNumber ?? "",
        recipientName: draft.recipientName,
        carrier: draft.company,
      }),
      unitId: draft.unitId,
      recipientName: draft.recipientName,
      carrier: draft.company,
      trackingCode: draft.trackingCode,
    };
    setBurstRecords((current) => [...current, record]);
    setBurstWork({
      draft,
      issues: [],
      suggestion: null,
      addressAcknowledged,
      duplicate: duplicated,
      duplicateAcknowledged: duplicated,
      savedId: packageId,
    });
    setBurstMessage(
      notificationError
        ? "Encomenda salva, mas o aviso não pôde ser preparado. Tente finalizar o lote novamente."
        : "",
    );
    setBurstStage("confirm");
    releaseBurstPreview();
    return true;
  }

  async function confirmBurstAddress() {
    const work = burstWork;
    if (!work || burstBusy) return;
    setPageError("");
    setBurstBusy(true);
    try {
      // O aceite físico substitui o formulário neste caso, mas continua
      // sendo enviado ao banco junto com o status determinístico da etiqueta.
      await persistBurst(work.draft, true, work.duplicate);
    } finally {
      setBurstBusy(false);
    }
  }

  async function submitBurstCorrection(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const work = burstWork;
    if (!work || !condominium || burstBusy) return;
    setPageError("");
    setBurstBusy(true);
    try {
      const draft = work.draft;
      const unit = units.find((candidate) => candidate.id === draft.unitId);
      const issues = burstIssues({
        address: draft.addressVerification,
        addressAcknowledged: work.addressAcknowledged,
        unitId: draft.unitId,
        unitExists: Boolean(unit),
        readUnitNumber: draft.readUnitNumber,
        trackingCode: draft.trackingCode,
        duplicated: work.duplicate && !work.duplicateAcknowledged,
        carrier: draft.company,
        deliveryPerson: draft.deliveryPerson,
      });
      if (issues.length) {
        setBurstWork({ ...work, issues });
        return;
      }

      if (!work.savedId) {
        await persistBurst(draft, work.addressAcknowledged, work.duplicate);
        return;
      }

      const { error } = await supabase.rpc("update_burst_package", {
        p_package_id: work.savedId,
        p_unit_id: draft.unitId,
        p_sender: nullifEmpty(draft.company),
        p_delivery_person: draft.deliveryPerson.trim(),
        p_tracking_code: nullifEmpty(normalizeTrackingCode(draft.trackingCode)),
        p_resident_name: nullifEmpty(draft.recipientName),
        p_recipient_is_resident: draft.recipientIsResident,
        p_address_status: draft.addressVerification?.status ?? "mismatch",
      });
      if (error) {
        setPageError(
          friendlyError(error, "Não foi possível salvar a correção."),
        );
        return;
      }

      const blockName = blocks.find(
        (candidate) => candidate.id === unit?.block_id,
      )?.name ?? null;
      setBurstRecords((current) =>
        current.map((record) =>
          record.id === work.savedId
            ? {
                ...record,
                label: burstConfirmationLabel({
                  blockName,
                  unitNumber: unit?.unit_number ?? "",
                  recipientName: draft.recipientName,
                  carrier: draft.company,
                }),
                unitId: draft.unitId,
                recipientName: draft.recipientName,
                carrier: draft.company,
                trackingCode: draft.trackingCode,
              }
            : record,
        ),
      );
      setBurstWork({ ...work, issues: [] });
      setBurstStage("confirm");
    } catch (error) {
      setPageError(friendlyError(error, "Não foi possível salvar a correção."));
    } finally {
      setBurstBusy(false);
    }
  }

  async function finishBurst() {
    if (!burstBatchId || burstBusy) return;
    setBurstBusy(true);
    setPageError("");
    setBurstMessage("");
    try {
      const { data, error } = await supabase.rpc("close_burst_batch", {
        p_batch_id: burstBatchId,
      });
      if (error || !data) {
        setPageError(
          friendlyError(error, "Não foi possível finalizar o lote."),
        );
        return;
      }

      const summary = data as BurstSummary;
      let automatic = 0;
      let failed = 0;
      for (const group of summary.groups ?? []) {
        if (group.channel !== "whatsapp" || group.status !== "pending") {
          continue;
        }
        try {
          const { error: sendError } = await supabase.functions.invoke(
            "send-package-notification",
            { body: { notificationId: group.notificationId } },
          );
          if (sendError) failed += 1;
          else automatic += 1;
        } catch {
          failed += 1;
        }
      }

      setBurstSummary(summary);
      setBurstMessage(
        `Lote encerrado: ${summary.totalPackages} encomenda(s), ` +
          `${summary.unitsNotified} apartamento(s) avisado(s)` +
          `${automatic ? `, ${automatic} mensagem(ns) automática(s)` : ""}` +
          `${failed ? `, ${failed} falha(s) de envio` : ""}.`,
      );
      setBurstStage("finished");
      releaseBurstPreview();
      await reloadPackages();
    } catch (error) {
      setPageError(friendlyError(error, "Não foi possível finalizar o lote."));
    } finally {
      setBurstBusy(false);
    }
  }

  function resetBurst() {
    releaseBurstPreview();
    if (condominium?.id) clearPersistedBurst(condominium.id);
    setBurstEnabled(false);
    setBurstStage("setup");
    setBurstBatchId("");
    setBurstRecords([]);
    setBurstWork(null);
    setBurstSummary(null);
    setBurstMessage("");
    setPageError("");
  }

  /**
   * Depois da leitura, a miniatura passa a usar o JPEG comprimido. A foto
   * original do celular (até 10 MB) deixa de ficar presa ao blob URL e ao
   * estado do item, o que derrubava o WebView em aparelhos com pouca memória.
   */
  function compressedBulkPreview(item: BulkItem, file: File) {
    const previewUrl = URL.createObjectURL(file);
    bulkPreviewUrls.current.add(previewUrl);
    if (item.previewUrl) {
      URL.revokeObjectURL(item.previewUrl);
      bulkPreviewUrls.current.delete(item.previewUrl);
    }
    return { source: file, previewUrl };
  }

  function handleBulkFilesChange(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (!files.length) return;

    const accepted = files.filter(
      (file) =>
        acceptedImageTypes.has(file.type) && file.size <= maximumImageSize,
    );
    if (!accepted.length) {
      setPageError("Nenhuma foto foi aceita. Use JPG, PNG ou WEBP de até 10 MB.");
      return;
    }
    setPageError("");
    setSuccessMessage("");
    if (accepted.length !== files.length) {
      setPageError(
        `${files.length - accepted.length} foto(s) ignorada(s): use JPG, PNG ou WEBP de até 10 MB.`,
      );
    }

    const newItems: BulkItem[] = accepted.map((file) => {
      const previewUrl = URL.createObjectURL(file);
      bulkPreviewUrls.current.add(previewUrl);
      return {
        id: crypto.randomUUID(),
        name: file.name,
        source: file,
        previewUrl,
        status: "queued",
        draft: null,
        message: "Na fila",
        duplicate: null,
        duplicateInQueue: false,
        allowDuplicate: false,
        createdPackageId: "",
        notificationPrepared: false,
        savedUnitLabel: "",
      };
    });
    commitBulkItems([...bulkItemsRef.current, ...newItems]);
    // Fotos novas não herdam o aceite dado para as anteriores.
    setBulkAddressAttested(false);
    setBulkDeliveryPerson((current) => current || lastDeliveryPerson);
  }

  function removeBulkItem(id: string) {
    if (bulkRunning) return;
    const item = bulkItemsRef.current.find((candidate) => candidate.id === id);
    if (item?.previewUrl) {
      URL.revokeObjectURL(item.previewUrl);
      bulkPreviewUrls.current.delete(item.previewUrl);
    }
    commitBulkItems(
      bulkItemsRef.current.filter((candidate) => candidate.id !== id),
    );
    recomputeQueueDuplicates();
  }

  function clearBulkQueue() {
    if (bulkRunning) return;
    for (const item of bulkItemsRef.current) {
      if (item.previewUrl) {
        URL.revokeObjectURL(item.previewUrl);
        bulkPreviewUrls.current.delete(item.previewUrl);
      }
    }
    commitBulkItems([]);
    setBulkAddressAttested(false);
    setBulkCompany("");
    setBulkDeliveryPerson(lastDeliveryPerson);
    setSuccessMessage("");
    setBulkNotificationMessage("");
    setBulkManualNotifications([]);
  }

  function updateBulkDraft(id: string, patch: Partial<PackageDraft>) {
    commitBulkItems(
      bulkItemsRef.current.map((item) =>
        item.id === id && item.draft
          ? { ...item, draft: { ...item.draft, ...patch } }
          : item,
      ),
    );
  }

  function updateBulkTracking(id: string, trackingCode: string) {
    updateBulkDraft(id, { trackingCode });
    // O rastreio mudou: a pré-checagem anterior não vale mais.
    patchBulkItem(id, { duplicate: null });
    recomputeQueueDuplicates();
  }

  function applyBulkDefaultsToReview() {
    if (bulkRunning) return;
    const deliveryPerson = (
      bulkDeliveryPerson.trim() || lastDeliveryPerson
    ).trim();
    const company = bulkCompany.trim();
    if (!deliveryPerson && !company) return;
    commitBulkItems(
      bulkItemsRef.current.map((item) => {
        if (item.status !== "review" || !item.draft) return item;
        return {
          ...item,
          draft: {
            ...item.draft,
            deliveryPerson: deliveryPerson || item.draft.deliveryPerson,
            company: company || item.draft.company,
          },
        };
      }),
    );
  }

  function acceptAllBulkDuplicates() {
    if (bulkRunning) return;
    commitBulkItems(
      bulkItemsRef.current.map((item) =>
        item.status === "review" && (item.duplicate || item.duplicateInQueue)
          ? { ...item, allowDuplicate: true }
          : item,
      ),
    );
  }

  async function readBulkItem(item: BulkItem) {
    if (!account || !condominium) return;
    const source = item.source;
    if (!source) {
      patchBulkItem(item.id, {
        status: "error",
        message: "A foto não está mais disponível. Remova e escolha de novo.",
      });
      return;
    }
    patchBulkItem(item.id, {
      status: "processing",
      message: "Lendo a etiqueta...",
    });

    let draft: PackageDraft;
    try {
      draft = await readLabelFromPhoto(source, {
        condominium,
        units,
        blocks,
        residents: authorizedResidents,
        currentBlockId,
        onProgress: (message) => patchBulkItem(item.id, { message }),
        onSample: collectLabelSampleInBackground,
        onLog: logRead,
      });
    } catch (error) {
      patchBulkItem(item.id, {
        status: "error",
        draft: null,
        message:
          error instanceof Error
            ? error.message
            : "Não foi possível ler esta foto.",
      });
      return;
    }

    if (isDeviceResourceError(draft.labelRead?.error)) {
      bulkCancelled.current = true;
      patchBulkItem(item.id, {
        status: "error",
        draft,
        message: friendlyError(
          draft.labelRead?.error,
          "O aparelho não conseguiu processar a foto.",
        ),
      });
      return;
    }

    // Empresa e entregador podem ser definidos uma vez para a fila inteira.
    // A leitura preenche o que faltar. Empresa não é obrigatória: a etiqueta
    // nem sempre traz a transportadora e isso não pode travar a fila.
    const readBlockId = availableBlocks.some((block) => block.id === draft.blockId)
      ? (draft.blockId as string)
      : "";
    const effective: PackageDraft = {
      ...draft,
      blockId: readBlockId,
      unitId: resolveDraftUnitId(readBlockId ? { ...draft, blockId: readBlockId } : draft),
      company: bulkCompany.trim() || draft.company.trim(),
      deliveryPerson: bulkDeliveryPerson.trim() || lastDeliveryPerson.trim(),
    };
    patchBulkItem(item.id, {
      ...compressedBulkPreview(item, effective.file),
      status: "review",
      draft: effective,
      message: "Etiqueta lida. Confira os dados.",
    });
  }

  /**
   * Lê a fila uma foto por vez. O porteiro pode revisar um item enquanto os
   * próximos ainda estão sendo lidos, sem acumular bitmaps na memória.
   */
  async function readBulkQueue(queue: BulkItem[]) {
    let cursor = 0;
    const workers = Array.from(
      { length: Math.min(BULK_READ_CONCURRENCY, queue.length) },
      async () => {
        while (!bulkCancelled.current) {
          const index = cursor;
          cursor += 1;
          if (index >= queue.length) return;
          await readBulkItem(queue[index]);
        }
      },
    );
    await Promise.all(workers);
  }

  /**
   * Uma chamada para todos os rastreios da fila: o aviso de "já recebido"
   * aparece antes do primeiro salvamento, não depois.
   */
  async function precheckBulkDuplicates() {
    if (!account) return;
    const codes = Array.from(
      new Set(
        bulkItemsRef.current
          .map((item) => normalizeTrackingCode(item.draft?.trackingCode))
          .filter(Boolean),
      ),
    );
    if (!codes.length) return;

    try {
      const { data, error } = await supabase.rpc("find_duplicate_packages", {
        p_condominium_id: account.condominium_id,
        p_tracking_codes: codes,
      });
      // Migration ainda não aplicada: o lote confere no servidor ao salvar.
      if (error) return;

      const byCode = new Map<string, BulkDuplicateInfo>();
      for (const row of (data ?? []) as Array<{
        tracking_code: string | null;
        unit_number: string | null;
        block_name: string | null;
        received_at: string | null;
      }>) {
        const code = normalizeTrackingCode(row.tracking_code);
        if (!code) continue;
        byCode.set(code, {
          unitNumber: row.unit_number ?? "",
          blockName: row.block_name,
          receivedAt: row.received_at ?? "",
        });
      }

      commitBulkItems(
        bulkItemsRef.current.map((item) =>
          item.status === "review"
            ? {
                ...item,
                duplicate:
                  byCode.get(normalizeTrackingCode(item.draft?.trackingCode)) ??
                  null,
              }
            : item,
        ),
      );
    } catch {
      // Pré-checagem é conveniência; o servidor continua sendo a autoridade.
    }
  }

  function bulkDuplicateMessage(info: BulkDuplicateInfo) {
    const block = info.blockName ? `${info.blockName} · ` : "";
    const received = info.receivedAt
      ? `, recebida em ${formatDate(info.receivedAt)}`
      : "";
    return `Já existe uma encomenda com este rastreio: ${block}${info.unitNumber}${received}. Se for outro volume, marque a confirmação.`;
  }

  function isMissingBulkRpc(error: { code?: string; message?: string }) {
    return (
      error.code === "PGRST202" ||
      /could not find the function|does not exist|schema cache/i.test(
        error.message ?? "",
      )
    );
  }

  /**
   * Grava o lote em uma única chamada. Cada foto volta como registrada,
   * duplicada ou com erro; nenhuma falha derruba as demais.
   */
  async function saveBulkBatch(items: BulkItem[]): Promise<string[]> {
    if (!account || !items.length) return [];
    const savedIds: string[] = [];

    for (let start = 0; start < items.length; start += BULK_SAVE_LIMIT) {
      const chunk = items.slice(start, start + BULK_SAVE_LIMIT);
      const ready = chunk.filter((item) => item.draft);
      for (const item of chunk) {
        if (!item.draft) {
          patchBulkItem(item.id, {
            status: "error",
            message: "Os dados desta foto se perderam. Remova e escolha de novo.",
          });
        }
      }
      if (!ready.length) continue;

      const payload = ready.map((item) => {
        const draft = item.draft as PackageDraft;
        return {
          unit_id: draft.unitId,
          sender: draft.company.trim(),
          delivery_person: draft.deliveryPerson.trim(),
          tracking_code: draft.trackingCode.trim(),
          resident_name: draft.recipientName.trim(),
          recipient_is_resident: draft.recipientIsResident,
          allow_duplicate: item.allowDuplicate,
          address_acknowledged:
            draft.addressVerification.status !== "verified" &&
            bulkAddressAttested,
          address_status: draft.addressVerification.status,
        };
      });

      for (const item of ready) {
        patchBulkItem(item.id, {
          status: "processing",
          message: "Salvando no caderno...",
        });
      }

      const { data, error } = await supabase.rpc("create_packages_batch", {
        p_condominium_id: account.condominium_id,
        p_items: payload,
      });

      if (error) {
        if (isMissingBulkRpc(error)) {
          await saveBulkBatchFallback(ready, savedIds);
          continue;
        }
        for (const item of ready) {
          patchBulkItem(item.id, { status: "error", message: error.message });
        }
        continue;
      }

      const results = (data ?? []) as BulkCreateResult[];
      const byIndex = new Map(results.map((row) => [row.item_index, row]));

      ready.forEach((item, index) => {
        const result = byIndex.get(index);
        if (!result) {
          patchBulkItem(item.id, {
            status: "error",
            message: "O servidor não devolveu o resultado desta foto.",
          });
          return;
        }

        if (result.package_id) {
          savedIds.push(result.package_id);
          const unit = units.find(
            (candidate) => candidate.id === item.draft?.unitId,
          );
          const blockName = unit
            ? blocks.find((block) => block.id === unit.block_id)?.name
            : "";
          const unitLabel = unit
            ? `${blockName ? `${blockName} · ` : ""}${unit.unit_number}`
            : "apartamento";
          patchBulkItem(item.id, {
            status: "done",
            message: `Encomenda registrada para ${unitLabel}.`,
            createdPackageId: result.package_id,
            notificationPrepared: false,
            savedUnitLabel: unitLabel,
            duplicate: null,
            duplicateInQueue: false,
          });
          rememberDeliveryPerson(item.draft?.deliveryPerson.trim() ?? "");
          releaseBulkItemFiles(item.id);
          return;
        }

        if (result.duplicate_unit_number) {
          const info: BulkDuplicateInfo = {
            unitNumber: result.duplicate_unit_number,
            blockName: result.duplicate_block_name,
            receivedAt: result.duplicate_received_at ?? "",
          };
          patchBulkItem(item.id, {
            status: "review",
            allowDuplicate: false,
            duplicate: info,
            message: bulkDuplicateMessage(info),
          });
          return;
        }

        patchBulkItem(item.id, {
          status: "error",
          message:
            result.error_message ?? "Não foi possível salvar esta foto.",
        });
      });
    }

    return savedIds;
  }

  /**
   * Caminho antigo, usado só enquanto a migration do lote não estiver
   * aplicada no projeto. Mantém o app funcionando durante a publicação.
   */
  async function saveBulkBatchFallback(
    items: BulkItem[],
    savedIds: string[],
  ) {
    if (!user || !account) return;
    for (const item of items) {
      const draft = item.draft;
      const unit = draft
        ? units.find((candidate) => candidate.id === draft.unitId)
        : undefined;
      if (!draft || !unit) {
        patchBulkItem(item.id, {
          status: "error",
          message: "Selecione o apartamento desta encomenda.",
        });
        continue;
      }
      try {
        const result = await persistPackage(draft, {
          userId: user.id,
          condominiumId: account.condominium_id,
          unit,
          company: draft.company,
          deliveryPerson: draft.deliveryPerson,
          allowDuplicate: item.allowDuplicate,
          isDamaged: false,
          damageFile: null,
        });
        savedIds.push(result.id);
        patchBulkItem(item.id, {
          status: "done",
          message: `Encomenda registrada para o apartamento ${unit.unit_number}.`,
          createdPackageId: result.id,
          notificationPrepared: false,
          savedUnitLabel: unit.unit_number,
          duplicate: null,
          duplicateInQueue: false,
        });
        rememberDeliveryPerson(draft.deliveryPerson.trim());
        releaseBulkItemFiles(item.id);
      } catch (error) {
        if (error instanceof DuplicatePackageError) {
          patchBulkItem(item.id, {
            status: "review",
            allowDuplicate: false,
            duplicate: { unitNumber: "", blockName: null, receivedAt: "" },
            message: error.message,
          });
        } else {
          patchBulkItem(item.id, {
            status: "error",
            message:
              error instanceof Error
                ? error.message
                : "Não foi possível salvar esta foto.",
          });
        }
      }
    }
  }

  async function saveReviewedItems() {
    if (bulkRunning) return;
    const saveable = bulkItemsRef.current.filter(
      (item) =>
        item.status === "review" &&
        item.draft &&
        bulkItemReasons(item).length === 0,
    );
    if (!saveable.length) return;

    setPageError("");
    setSuccessMessage("");
    setBulkRunning(true);
    let savedIds: string[] = [];
    let notified = false;
    try {
      savedIds = await saveBulkBatch(saveable);
      if (savedIds.length && bulkNotifyOnReceive) {
        await notifyBulkPackages(savedIds);
        notified = true;
      }
      const remaining = bulkItemsRef.current.filter(
        (item) => item.status === "review",
      ).length;
      setSuccessMessage(
        savedIds.length
          ? `${savedIds.length} encomenda(s) registrada(s).${
              remaining ? ` ${remaining} ainda precisa(m) de revisão.` : ""
            }`
          : "Nenhuma encomenda foi salva. Confira os dados.",
      );
    } finally {
      setBulkRunning(false);
    }
    // Só recarrega o caderno se algo mudou; o aviso já recarrega quando envia.
    if (savedIds.length && !notified) await reloadPackages();
  }

  async function saveSingleBulkItem(item: BulkItem) {
    if (bulkRunning) return;
    setPageError("");
    setBulkRunning(true);
    let savedIds: string[] = [];
    let notified = false;
    try {
      savedIds = await saveBulkBatch([item]);
      if (savedIds.length && bulkNotifyOnReceive) {
        await notifyBulkPackages(savedIds);
        notified = true;
      }
    } finally {
      setBulkRunning(false);
    }
    if (savedIds.length && !notified) await reloadPackages();
  }

  async function notifyBulkPackages(packageIds: string[]) {
    if (!packageIds.length || bulkNotifying) return;

    setPageError("");
    setBulkNotificationMessage("");
    setBulkManualNotifications([]);
    setBulkNotifying(true);
    try {
      const { data, error } = await supabase.rpc(
        "register_bulk_package_notifications",
        { p_package_ids: packageIds },
      );
      if (error) throw new Error(error.message);

      const notifications = (Array.isArray(data) ? data : []) as BulkPackageNotification[];
      const preparedPackageIds = new Set(
        notifications.flatMap((notification) => notification.package_ids ?? []),
      );
      commitBulkItems(
        bulkItemsRef.current.map((item) =>
          preparedPackageIds.has(item.createdPackageId)
            ? { ...item, notificationPrepared: true }
            : item,
        ),
      );

      const manualNotifications: BulkManualNotification[] = [];
      let automaticSent = 0;
      let skipped = 0;

      for (const notification of notifications) {
        if (!notification.id || !notification.recipient || !notification.message) {
          skipped += 1;
          continue;
        }

        const packageCount = notification.package_ids.length;
        const manualLink = whatsappLink(notification.recipient, notification.message);
        if (notification.channel !== "whatsapp" || notification.status !== "pending") {
          manualNotifications.push({
            unitLabel: notification.unit_label,
            packageCount,
            link: manualLink,
          });
          continue;
        }

        try {
          const { data: sendResult, error: sendError } =
            await supabase.functions.invoke("send-package-notification", {
              body: { notificationId: notification.id },
            });
          if (sendError || sendResult?.status === "failed") {
            manualNotifications.push({
              unitLabel: notification.unit_label,
              packageCount,
              link: manualLink,
            });
          } else {
            automaticSent += 1;
          }
        } catch {
          manualNotifications.push({
            unitLabel: notification.unit_label,
            packageCount,
            link: manualLink,
          });
        }
      }

      setBulkManualNotifications(manualNotifications);
      const parts: string[] = [];
      if (automaticSent) {
        parts.push(
          `${automaticSent} aviso${automaticSent === 1 ? "" : "s"} enviado${automaticSent === 1 ? "" : "s"} automaticamente`,
        );
      }
      if (manualNotifications.length) {
        parts.push(
          `${manualNotifications.length} aviso${manualNotifications.length === 1 ? "" : "s"} automático${manualNotifications.length === 1 ? "" : "s"} indisponível; use o fallback manual abaixo`,
        );
      }
      if (skipped) parts.push(`${skipped} apartamento${skipped === 1 ? "" : "s"} sem WhatsApp cadastrado`);
      setBulkNotificationMessage(
        parts.length ? `${parts.join("; ")}.` : "Não há avisos novos para enviar.",
      );
      await reloadPackages();
    } catch (error) {
      setPageError(
        error instanceof Error
          ? `Não foi possível preparar os avisos do lote. ${error.message}`
          : "Não foi possível preparar os avisos do lote.",
      );
    } finally {
      setBulkNotifying(false);
    }
  }

  async function startBulkImport() {
    if (!account || !condominium || bulkRunning) return;
    const queue = bulkItemsRef.current.filter(
      (item) => item.status === "queued",
    );
    if (!queue.length) return;

    setPageError("");
    setSuccessMessage("");
    bulkCancelled.current = false;
    setBulkRunning(true);
    let savedPackageIds: string[] = [];
    let notified = false;
    try {
      await readBulkQueue(queue);

      if (bulkCancelled.current) {
        setSuccessMessage(
          "Leitura interrompida. Confira as fotos já lidas na fila.",
        );
      } else {
        await precheckBulkDuplicates();
        recomputeQueueDuplicates();

        const saveable = bulkItemsRef.current.filter(
          (item) =>
            item.status === "review" &&
            item.draft &&
            bulkItemReasons(item).length === 0,
        );
        savedPackageIds = await saveBulkBatch(saveable);
        if (savedPackageIds.length && bulkNotifyOnReceive) {
          await notifyBulkPackages(savedPackageIds);
          notified = true;
        }

        const remaining = bulkItemsRef.current.filter(
          (item) => item.status === "review",
        ).length;
        if (remaining) {
          setSuccessMessage(
            `${
              savedPackageIds.length
                ? `${savedPackageIds.length} encomenda(s) registrada(s). `
                : ""
            }${remaining} foto(s) ainda precisa(m) de revisão.`,
          );
        } else {
          setSuccessMessage(
            savedPackageIds.length
              ? `${savedPackageIds.length} encomenda(s) registrada(s).`
              : "Nenhuma encomenda foi registrada. Confira os dados.",
          );
        }
      }
    } finally {
      setBulkRunning(false);
    }
    if (savedPackageIds.length && !notified) await reloadPackages();
  }

  async function retryBulkItem(item: BulkItem) {
    if (bulkRunning) return;
    bulkCancelled.current = false;
    setBulkRunning(true);
    try {
      if (item.draft) {
        // A leitura está boa; o erro foi na gravação. Volta para a revisão.
        patchBulkItem(item.id, {
          status: "review",
          message: "Confira os dados e salve novamente.",
        });
      } else {
        await readBulkItem(item);
        await precheckBulkDuplicates();
        recomputeQueueDuplicates();
      }
    } finally {
      setBulkRunning(false);
    }
    await reloadPackages();
  }

  async function notifyPackage(packageId: string, isAutoFromReception = false) {
    setPageError("");
    setNotificationMessage("");
    setNotificationLink("");
    setNotifyingId(packageId);
    try {
      const { data, error } = await supabase.rpc(
        "register_package_notification",
        { p_package_id: packageId },
      );
      if (error) {
        if (!isAutoFromReception) {
          setPageError(error.message);
        }
        return;
      }
      const notification = (
        Array.isArray(data) ? data[0] : data
      ) as PackageNotification | null;
      if (!notification?.recipient || !notification?.message) {
        if (!isAutoFromReception) {
          setPageError("Não foi possível preparar o aviso ao morador.");
        }
        return;
      }

      // Canal automático: dispara Edge Function em background
      if (notification.channel === "whatsapp" && notification.status === "pending") {
        if (!isAutoFromReception) {
          setNotificationMessage("Enviando aviso automático ao morador...");
        }
        try {
          const { data: sendResult, error: sendError } =
            await supabase.functions.invoke("send-package-notification", {
              body: { notificationId: notification.id },
            });
          if (sendError || sendResult?.status === "failed") {
            console.error("send-package-notification error:", sendError, sendResult);
            // Oferece fallback manual apenas quando o porteiro clica no botão "Avisar morador"
            if (!isAutoFromReception) {
              const link = whatsappLink(notification.recipient, notification.message);
              const detail = sendResult?.error ? ` (${sendResult.error})` : "";
              setNotificationMessage(
                `Envio automático indisponível${detail}. Clique abaixo para enviar manualmente:`,
              );
              setNotificationLink(link);
            }
          } else {
            setNotificationMessage("✅ Morador avisado automaticamente pelo WhatsApp!");
          }
        } catch (err) {
          console.error("send-package-notification exception:", err);
          if (!isAutoFromReception) {
            const link = whatsappLink(notification.recipient, notification.message);
            setNotificationMessage(
              "Envio automático indisponível. Clique abaixo para enviar manualmente:",
            );
            setNotificationLink(link);
          }
        }
      } else {
        // Canal manual: abre wa.me se foi acionado manualmente pelo porteiro
        if (!isAutoFromReception) {
          const link = whatsappLink(notification.recipient, notification.message);
          setNotificationMessage("Aviso registrado. Abrindo o WhatsApp...");
          setNotificationLink(link);
          window.open(link, "_blank", "noopener,noreferrer");
        }
      }

      await reloadPackages();
    } catch (error) {
      if (!isAutoFromReception) {
        setPageError(
          error instanceof Error
            ? `Não foi possível avisar o morador. ${error.message}`
            : "Não foi possível avisar o morador.",
        );
      }
    } finally {
      setNotifyingId("");
    }
  }

  async function handleCollection(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const packageIds = selectedCollectionIds.filter((id) =>
      collectionCandidateIds.includes(id),
    );
    if (!collectionBaseId || !packageIds.length || !collectionName.trim()) return;
    if (packageIds.length > 50) {
      setPageError("Selecione no máximo 50 encomendas por retirada.");
      return;
    }
    const canvas = signatureCanvas.current;
    if (!canvas || !signatureHasInk.current || !porterConfirmed) {
      setPageError("Peça a assinatura do morador e confirme que você presenciou a retirada.");
      return;
    }

    setPageError("");
    setSavingCollection(true);
    try {
      const { data, error } = await supabase.rpc(
        "confirm_package_collection_batch",
        {
          p_package_ids: packageIds,
          p_collected_by_name: collectionName.trim(),
          p_resident_signature: signatureDataUrl(canvas),
          p_porter_confirmed: porterConfirmed,
        },
      );
      if (error) {
        setPageError(error.message);
        return;
      }
      // O banco grava a mesma assinatura e o mesmo horário em todos os IDs.
      const count =
        typeof data === "number" ? data : packageIds.length;
      cancelCollection();
      await reloadPackages();
      setSuccessMessage(`Retirada registrada em ${count} encomenda(s).`);
    } catch (error) {
      setPageError(
        error instanceof Error
          ? `Não foi possível registrar a retirada. ${error.message}`
          : "Não foi possível registrar a retirada.",
      );
    } finally {
      setSavingCollection(false);
    }
  }

  useEffect(() => {
    if (!collectionBaseId) return;
    const canvas = signatureCanvas.current;
    if (!canvas) return;
    const context = canvas.getContext("2d");
    if (!context) {
      setPageError("Não foi possível abrir o espaço para assinatura neste dispositivo.");
      return;
    }
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.lineWidth = 3.5;
    context.lineCap = "round";
    context.lineJoin = "round";
    context.strokeStyle = "#172033";

    const restored = restoredSignature.current;
    restoredSignature.current = "";
    if (restored) {
      const image = new Image();
      image.onload = () => {
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        signatureHasInk.current = true;
        setHasSignature(true);
      };
      image.src = restored;
      return;
    }

    signatureHasInk.current = false;
    setHasSignature(false);
    setPorterConfirmed(false);
  }, [collectionBaseId]);

  function drawSignature(event: PointerEvent<HTMLCanvasElement>) {
    const canvas = signatureCanvas.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return;
    const bounds = canvas.getBoundingClientRect();
    const x = ((event.clientX - bounds.left) / bounds.width) * canvas.width;
    const y = ((event.clientY - bounds.top) / bounds.height) * canvas.height;

    if (event.type === "pointerdown") {
      event.preventDefault();
      canvas.setPointerCapture(event.pointerId);
      context.beginPath();
      context.moveTo(x, y);
      context.lineTo(x, y);
      context.stroke();
      signatureHasInk.current = true;
      setHasSignature(true);
      return;
    }

    if (event.type === "pointermove" && event.buttons === 1) {
      context.lineTo(x, y);
      context.stroke();
    }
  }

  function clearSignature() {
    const canvas = signatureCanvas.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return;
    context.clearRect(0, 0, canvas.width, canvas.height);
    signatureHasInk.current = false;
    setHasSignature(false);
    setPorterConfirmed(false);
  }

  function cancelCollection() {
    if (account) void clearReceptionDraft(account.condominium_id);
    restoredSignature.current = "";
    const url = new URL(window.location.href);
    if (url.searchParams.get("collect") === collectionBaseId) {
      window.history.back();
    }
    setCollectionBaseId("");
    setCollectionSelectionOverride(null);
    setCollectionName("");
    setPorterConfirmed(false);
    setHasSignature(false);
    signatureHasInk.current = false;
  }

  function toggleCollectionId(id: string) {
    setCollectionSelectionOverride((current) => {
      const selected = current ?? collectionCandidateIds;
      return selected.includes(id)
        ? selected.filter((value) => value !== id)
        : [...selected, id];
    });
  }

  async function copyDiagnostics() {
    if (!lastLabelRead) return;
    try {
      await navigator.clipboard.writeText(
        buildLabelDiagnostics(lastLabelRead, {
          cep: condominium?.cep ?? "",
          status: addressVerification?.status ?? "unknown",
        }),
      );
      setOcrMessage("Diagnóstico copiado. Envie o texto para o suporte.");
    } catch {
      setPageError(
        "Não foi possível copiar o diagnóstico. Tire um print desta tela.",
      );
    }
  }

  async function handleSignOut() {
    try {
      await signOut();
    } catch (error) {
      setPageError(error instanceof Error ? error.message : "Não foi possível sair.");
    }
  }

  async function handleInstallApp() {
    if (!installPrompt) return;
    const prompt = installPrompt;
    setInstallPrompt(null);
    try {
      await prompt.prompt();
      void prompt.userChoice.catch(() => undefined);
    } catch {
      setPageError(
        "Não foi possível abrir a instalação. Use o menu do Chrome → Instalar app.",
      );
    }
  }

  function clearDamagePhoto() {
    if (damagePreviewUrl.startsWith("blob:")) {
      URL.revokeObjectURL(damagePreviewUrl);
    }
    setDamagePreviewUrl("");
    setDamageFile(null);
  }

  function handleDamagePhotoChange(event: ChangeEvent<HTMLInputElement>) {
    const image = event.target.files?.[0];
    event.target.value = "";
    if (!image) return;
    if (!acceptedImageTypes.has(image.type)) {
      setPageError("Use uma foto JPG, PNG ou WebP.");
      return;
    }
    if (image.size > maximumImageSize) {
      setPageError("A foto precisa ter no máximo 10 MB.");
      return;
    }
    clearDamagePhoto();
    setDamageFile(image);
    setDamagePreviewUrl(URL.createObjectURL(image));
    setPageError("");
  }

  function clearPreviewUrl() {
    // As prévias são blob URLs; revogar evita acumular memória no celular ao
    // cancelar, trocar de foto ou registrar a encomenda.
    if (previewUrl.startsWith("blob:")) URL.revokeObjectURL(previewUrl);
    setPreviewUrl("");
    clearDamagePhoto();
  }

  function resetPhoto() {
    clearPreviewUrl();
    setFile(null);
    setIsDamaged(false);
    setUnitCandidates([]);
    setUnitId("");
    setCompany("");
    setDeliveryPerson("");
    setTrackingCode("");
    setTrackingCodeDetected(false);
    setRecipientName("");
    setRecipientNameDetected(false);
    setRecipientIsResident(false);
    setAddressVerification(null);
    setMismatchAcknowledged(false);
    setOcrMessage("");
    setDuplicateWarning("");
    setNotificationMessage("");
    setNotificationLink("");
    setNotifyOnReceive(true);
    setLastLabelRead(null);
    setPageError("");
    setSuccessMessage("");
    allowDuplicate.current = false;
  }

  /** Volta ao início sem registrar nada, mesmo se a leitura ainda estiver rodando. */
  function cancelReception() {
    readRequestId.current += 1;
    if (account) void clearReceptionDraft(account.condominium_id);
    resetPhoto();
    setIsReading(false);
    setIsSaving(false);
    navigateToView("home", true);
  }

  if (loading) {
    return <div className="loading-screen">Carregando acesso do porteiro...</div>;
  }

  if (!account || !condominium) {
    return (
      <main className="porter-shell">
        <section className="porter-card">
          <h1>Acesso indisponível</h1>
          <p role="alert">{pageError || "Solicite ajuda ao Super Admin."}</p>
          <button className="porter-secondary-button" onClick={() => void handleSignOut()}>
            Sair
          </button>
        </section>
      </main>
    );
  }

  return (
    <main className="porter-shell">
      {cameraOpen && (
        <PorterCameraCapture
          onCapture={handleCameraCapture}
          onClose={() => setCameraOpen(false)}
          onFallback={handleCameraFallback}
        />
      )}
      <header className="porter-header">
        <div>
          <span>{condominium.name}</span>
          <h1>Olá, {account.name}</h1>
          {currentPortaria && (
            <p
              className="porter-portaria-label"
              style={{ margin: "6px 0 0", color: "#d3def3", fontSize: 13 }}
            >
              Você está na {portariaLabel(currentPortaria)}
            </p>
          )}
          {onPlantation && currentPortaria && (
            <span
              className="porter-shift-badge"
              style={{
                display: "inline-block",
                marginTop: 6,
                padding: "4px 8px",
                borderRadius: 8,
                background: "rgba(255, 255, 255, 0.16)",
                color: "#fff",
                fontSize: 12,
                fontWeight: 600,
              }}
            >
              Plantão — origem:{" "}
              {homePortaria ? portariaLabel(homePortaria) : "não identificada"}
            </span>
          )}
        </div>
        <div className="porter-header-actions">
          {installPrompt && (
            <button
              className="porter-install-button"
              type="button"
              onClick={() => void handleInstallApp()}
            >
              <Download size={18} aria-hidden="true" />
              <span>Instalar app</span>
            </button>
          )}
          <button
            className="porter-logout"
            aria-label="Sair"
            onClick={() => void handleSignOut()}
          >
            <LogOut size={20} />
          </button>
        </div>
      </header>

      {burstEnabled && burstStage !== "setup" && burstStage !== "finished" && (
        <div className="burst-session-bar" role="status">
          <div className="burst-session-info">
            <strong>{burstRecords.length} pacote(s) no lote</strong>
            <span>
              Entregador: {burstDeliveryLabel(burstDelivery) || "não informado"}
            </span>
          </div>
          <button
            className="burst-session-switch"
            type="button"
            onClick={() => {
              setBurstSameDelivery(false);
              setBurstDelivery({ name: "", document: "" });
              updateBurstDraft({ deliveryPerson: "" });
              setBurstStage("ready");
            }}
          >
            Trocar entregador
          </button>
        </div>
      )}

      <div className="porter-content">
        {pageError && <p className="porter-error" role="alert">{pageError}</p>}
        {successMessage && (
          <p className="porter-success" role="status">
            <Check size={18} />
            {successMessage}
          </p>
        )}
        {notificationMessage && (
          <p className="porter-success" role="status">
            <Check size={18} />
            {notificationMessage}
            {notificationLink && (
              <a
                className="porter-whatsapp-link"
                href={notificationLink}
                target="_blank"
                rel="noreferrer"
              >
                Abrir conversa no WhatsApp (sem custo)
              </a>
            )}
          </p>
        )}

        {activeView === "home" && (
          <>
            {condominiumAccessBlocked && (
              <section className="porter-card porter-access-blocked" role="status">
                <h2>Acesso bloqueado</h2>
                <p>
                  O prazo de acesso do condomínio venceu ou foi suspenso. Entre
                  em contato com o suporte técnico para regularizar. Nenhuma
                  operação de portaria pode ser feita até lá.
                </p>
              </section>
            )}

            <input
              ref={burstInput}
              className="porter-hidden-input"
              type="file"
              accept="image/*"
              capture="environment"
              onChange={handleBurstPhotoChange}
            />

            <label className="burst-toggle-row">
              <input
                type="checkbox"
                checked={burstEnabled}
                disabled={
                  burstStage !== "setup" && burstStage !== "finished"
                }
                onChange={(event) => {
                  if (event.target.checked) {
                    setBurstEnabled(true);
                    setBurstStage("setup");
                  } else {
                    resetBurst();
                  }
                }}
              />
              <span>
                <strong>Recebimento em massa</strong>
                <small>
                  Uma foto por pacote, sem repetir formulário. Avisos agrupados
                  por apartamento ao finalizar.
                </small>
              </span>
            </label>

            {!burstEnabled ? (
              <>
            <section className="porter-card porter-receive-card">
              {!file && (
                <div className="porter-home-hero-heading">
                  <strong>PORTARIA</strong>
                  <PackageCheck size={34} aria-hidden="true" />
                  <h2>Registrar encomenda</h2>
                  <p>Fotografe a etiqueta para começar</p>
                </div>
              )}
              <input
                ref={imageInput}
                className="porter-hidden-input"
                type="file"
                accept="image/*"
                capture="environment"
                onChange={(event) => void handlePhotoChange(event)}
              />
              {!file ? (
                <>
                  <button
                    className="porter-camera-button"
                    type="button"
                    onClick={openCamera}
                    disabled={!units.length && !condominiumAccessBlocked}
                  >
                    <Camera size={22} aria-hidden="true" />
                    <span>Tirar foto</span>
                  </button>
                  <p className="field-hint">
                    Enquadre a etiqueta inteira, com boa luz e a lente limpa.
                    Segure firme: foto tremida é a maior causa de leitura
                    incompleta.
                  </p>
                  {!units.length && (
                    <p className="porter-error">
                      {condominiumAccessBlocked
                        ? "Acesso suspenso. Fale com o suporte técnico."
                        : "Não há apartamentos ativos nesta portaria."}
                    </p>
                  )}
                </>
              ) : (
                <>
                  <div className="porter-photo-preview">
                    <img src={previewUrl} alt="Foto da etiqueta da encomenda" />
                    <div className="porter-photo-actions">
                      <button
                        type="button"
                        className="porter-secondary-button"
                        onClick={resetPhoto}
                        disabled={isReading || isSaving}
                      >
                        Tirar outra foto
                      </button>
                      <button
                        type="button"
                        className="porter-cancel-button"
                        onClick={cancelReception}
                        disabled={isSaving}
                      >
                        Cancelar
                      </button>
                    </div>
                  </div>
                  <p className="porter-ocr-status" role="status">
                    {isReading
                      ? ocrMessage || "Analisando a foto..."
                      : ocrMessage}
                  </p>
                  {readLog.length > 0 && (
                    <details className="porter-diagnostics porter-read-log" open={isReading}>
                      <summary>Log da leitura em tempo real</summary>
                      <ol>
                        {readLog.map((line, index) => (
                          <li key={`${index}-${line}`}>{line}</li>
                        ))}
                      </ol>
                    </details>
                  )}
                  {lastLabelRead && !isReading && (
                    <details className="porter-diagnostics">
                      <summary>Diagnóstico da leitura</summary>
                      <p>
                        {lastLabelRead.attempts
                          .map(
                            (attempt) =>
                              `${attempt.pass}: ${attempt.characters} caract. em ${attempt.durationMs} ms`,
                          )
                          .join(" · ")}
                      </p>
                      <pre className="porter-diagnostics-text">
                        {lastLabelRead.text}
                      </pre>
                      <button
                        className="text-button"
                        type="button"
                        onClick={() => void copyDiagnostics()}
                      >
                        Copiar diagnóstico
                      </button>
                    </details>
                  )}
                  {addressVerification && !isReading && (
                    <div
                      className={`porter-address-check porter-address-check-${addressVerification.status}`}
                      role={
                        addressVerification.status === "verified"
                          ? "status"
                          : "alert"
                      }
                    >
                      <p>{addressVerification.message}</p>
                      {addressVerification.status === "unknown" && (
                        <p className="porter-address-check-detail">
                          Não foi possível confirmar o endereço automaticamente;
                          confira na etiqueta antes de salvar.
                        </p>
                      )}
                      {addressVerification.status === "mismatch" && (
                        <label className="porter-mismatch-check">
                          <input
                            type="checkbox"
                            checked={mismatchAcknowledged}
                            onChange={(event) =>
                              setMismatchAcknowledged(event.target.checked)
                            }
                          />
                          Confirmo que conferi a etiqueta fisicamente e a entrega
                          pertence a este condomínio.
                        </label>
                      )}
                    </div>
                  )}

                  {!isReading && (
                    <form
                      ref={receiveForm}
                      className="porter-form"
                      onSubmit={handleReceive}
                    >
                      {hasBlocks && availableBlocks.length > 0 && (
                        <label>
                          Bloco
                          <select
                            value={selectedBlockId}
                            onChange={(event) => {
                              const nextBlockId = event.target.value;
                              setSelectedBlockId(nextBlockId);
                              const inBlock = nextBlockId
                                ? unitCandidates.filter(
                                    (unit) => unit.block_id === nextBlockId,
                                  )
                                : unitCandidates;
                              if (
                                unitId &&
                                !inBlock.some((unit) => unit.id === unitId)
                              ) {
                                setUnitId(
                                  inBlock.length === 1 ? inBlock[0].id : "",
                                );
                              } else if (!unitId && inBlock.length === 1) {
                                setUnitId(inBlock[0].id);
                              }
                            }}
                          >
                            {!currentBlockId && (
                              <option value="">Todos os blocos</option>
                            )}
                            {availableBlocks.map((block) => (
                              <option key={block.id} value={block.id}>
                                {block.name}
                              </option>
                            ))}
                          </select>
                          {currentBlockId && (
                            <small>
                              Bloco definido pela portaria e preenchido pela
                              leitura da etiqueta.
                            </small>
                          )}
                        </label>
                      )}
                      <label>
                        Apartamento
                        <select
                          required
                          value={unitId}
                          onChange={(event) => setUnitId(event.target.value)}
                        >
                          <option value="">Selecione o apartamento</option>
                          {unitCandidates.length > 0 && (
                            <optgroup label="Sugestões da etiqueta">
                              {unitCandidates.map((unit) => (
                                <option key={`suggested-${unit.id}`} value={unit.id}>
                                  {blocks.find((block) => block.id === unit.block_id)?.name
                                    ? `${blocks.find((block) => block.id === unit.block_id)?.name} · `
                                    : ""}
                                  {unit.unit_number}
                                </option>
                              ))}
                            </optgroup>
                          )}
                          <optgroup label="Apartamentos desta portaria">
                            {selectableUnits.map((unit) => (
                              <option key={unit.id} value={unit.id}>
                                {blocks.find((block) => block.id === unit.block_id)?.name
                                  ? `${blocks.find((block) => block.id === unit.block_id)?.name} · `
                                  : ""}
                                {unit.unit_number}
                              </option>
                            ))}
                          </optgroup>
                        </select>
                        {readUnitNumber && unitCandidates.length === 0 && (
                          <p className="porter-error" role="alert">
                            A etiqueta indica o apartamento {readUnitNumber}
                            {lastLabelRead?.numericText
                              ? ` (CEP ${lastLabelRead.numericText})`
                              : ""}
                            , mas esse número não está no cadastro desta
                            portaria. Confira a etiqueta e selecione o
                            apartamento manualmente.
                          </p>
                        )}
                        {readUnitNumber && unitCandidates.length > 1 && (
                          <small>
                            A etiqueta indica o apartamento {readUnitNumber};
                            escolha a unidade correta nas sugestões acima.
                          </small>
                        )}
                        {unitCandidates.length === 1 && (
                          <small>Apartamento reconhecido. Confira antes de salvar.</small>
                        )}
                        {selectedUnit && (
                          <small className="porter-resident-hint">
                            {selectedUnitResidentNames.length
                              ? `Moradores cadastrados para conferência: ${selectedUnitResidentNames.join(", ")}`
                              : "Não há moradores cadastrados nesta unidade; confira o nome impresso na etiqueta."}
                          </small>
                        )}
                      </label>
                      <label>
                        Nome do destinatário
                        <input
                          required
                          autoComplete="name"
                          maxLength={120}
                          value={recipientName}
                          onChange={(event) => {
                            setRecipientName(event.target.value);
                            setRecipientIsResident(false);
                          }}
                        />
                        {recipientNameDetected && (
                          <small>Nome lido da etiqueta; confira antes de salvar.</small>
                        )}
                        {!recipientNameDetected && (
                          <small>
                            Não foi possível ler o nome automaticamente; confira a etiqueta e informe o destinatário.
                          </small>
                        )}
                      </label>

                      <label className="porter-resident-confirmation">
                        <input
                          type="checkbox"
                          checked={recipientIsResident}
                          onChange={(event) =>
                            setRecipientIsResident(event.target.checked)
                          }
                        />
                        <span>
                          O destinatário é morador deste apartamento.
                          <small className="porter-checkbox-hint">
                            Ao marcar, o nome será cadastrado como morador da unidade se ainda não constar.
                          </small>
                        </span>
                      </label>

                      <label>
                        Nome do entregador
                        <input
                          required
                          autoComplete="off"
                          maxLength={120}
                          value={deliveryPerson}
                          onChange={(event) => setDeliveryPerson(event.target.value)}
                        />
                        {lastDeliveryPerson &&
                          deliveryPerson !== lastDeliveryPerson && (
                            <button
                              className="text-button"
                              type="button"
                              onClick={() => setDeliveryPerson(lastDeliveryPerson)}
                            >
                              Usar último entregador ({lastDeliveryPerson})
                            </button>
                          )}
                      </label>

                      <label className="porter-resident-confirmation">
                        <input
                          type="checkbox"
                          checked={notifyOnReceive}
                          onChange={(event) =>
                            setNotifyOnReceive(event.target.checked)
                          }
                        />
                        Avisar o morador no WhatsApp ao registrar.
                      </label>

                      <label>
                        Empresa (opcional)
                        <input
                          autoComplete="organization"
                          maxLength={120}
                          value={company}
                          onChange={(event) => setCompany(event.target.value)}
                        />
                      </label>

                      <label>
                        Código de rastreio (opcional)
                        <input
                          autoComplete="off"
                          maxLength={80}
                          value={trackingCode}
                          onChange={(event) => setTrackingCode(event.target.value)}
                        />
                        {trackingCodeDetected && (
                          <small>Detectado automaticamente; corrija se necessário.</small>
                        )}
                      </label>

                      {duplicateWarning && (
                        <div className="porter-duplicate-warning" role="alert">
                          <p>{duplicateWarning}</p>
                          <button
                            className="porter-secondary-button"
                            type="button"
                            onClick={() => {
                              allowDuplicate.current = true;
                              receiveForm.current?.requestSubmit();
                            }}
                          >
                            Registrar mesmo assim
                          </button>
                        </div>
                      )}

                      <div className="porter-damage-field">
                        <label className="porter-damage-toggle">
                          <input
                            type="checkbox"
                            checked={isDamaged}
                            disabled={isSaving}
                            onChange={(event) => {
                              setIsDamaged(event.target.checked);
                              if (!event.target.checked) clearDamagePhoto();
                            }}
                          />
                          <AlertTriangle size={18} aria-hidden="true" />
                          <span>Pacote chegou avariado</span>
                        </label>
                        <p className="field-hint">
                          A foto da etiqueta não é salva. Se houver avaria, tire
                          uma foto do volume inteiro — ela fica guardada por 20
                          dias e depois é excluída.
                        </p>
                        {isDamaged && (
                          <div className="porter-damage-photo">
                            <input
                              ref={damageInput}
                              className="porter-hidden-input"
                              type="file"
                              accept="image/*"
                              capture="environment"
                              onChange={handleDamagePhotoChange}
                            />
                            {!damageFile ? (
                              <button
                                className="porter-secondary-button"
                                type="button"
                                onClick={() => damageInput.current?.click()}
                                disabled={isSaving}
                              >
                                <Camera size={18} aria-hidden="true" />
                                Fotografar avaria
                              </button>
                            ) : (
                              <div className="porter-photo-preview">
                                <img
                                  src={damagePreviewUrl}
                                  alt="Foto do volume avariado"
                                />
                                <div className="porter-photo-actions">
                                  <button
                                    className="porter-secondary-button"
                                    type="button"
                                    onClick={() => damageInput.current?.click()}
                                    disabled={isSaving}
                                  >
                                    Tirar outra foto
                                  </button>
                                  <button
                                    className="porter-cancel-button"
                                    type="button"
                                    onClick={clearDamagePhoto}
                                    disabled={isSaving}
                                  >
                                    Remover
                                  </button>
                                </div>
                              </div>
                            )}
                          </div>
                        )}
                      </div>

                      <div className="porter-form-actions">
                        <button
                          className="porter-primary-button"
                          disabled={
                            isSaving ||
                            !unitId ||
                            (isDamaged && !damageFile) ||
                            (addressVerification?.status === "mismatch" &&
                              !mismatchAcknowledged)
                          }
                        >
                          {isSaving ? "Salvando..." : "Confirmar recebimento"}
                        </button>
                        <button
                          className="porter-cancel-button"
                          type="button"
                          onClick={cancelReception}
                          disabled={isSaving}
                        >
                          Cancelar
                        </button>
                      </div>
                    </form>
                  )}
                </>
              )}
            </section>

            {!file && (
              <>
                <section className="porter-card porter-bulk-card">
                  <div className="porter-section-heading">
                    <div>
                      <h2>Importar várias fotos</h2>
                      <p>
                        Selecione várias etiquetas da galeria. O sistema lê as
                        etiquetas e você confere tudo antes de salvar.
                      </p>
                    </div>
                    <ClipboardList size={24} aria-hidden="true" />
                  </div>
                  <input
                    ref={bulkInput}
                    className="porter-hidden-input"
                    type="file"
                    accept="image/*"
                    multiple
                    onChange={(event) => void handleBulkFilesChange(event)}
                  />
                  <div className="porter-bulk-config">
                    <label>
                      Empresa padrão (opcional)
                      <input
                        autoComplete="off"
                        maxLength={120}
                        placeholder="Ex.: Shopee"
                        value={bulkCompany}
                        disabled={bulkRunning}
                        onChange={(event) => setBulkCompany(event.target.value)}
                      />
                    </label>
                    <label>
                      Entregador padrão
                      <input
                        autoComplete="off"
                        maxLength={120}
                        placeholder="Nome de quem entregou"
                        value={bulkDeliveryPerson}
                        disabled={bulkRunning}
                        onChange={(event) =>
                          setBulkDeliveryPerson(event.target.value)
                        }
                      />
                    </label>
                    <label className="porter-mismatch-check porter-bulk-notify-check">
                      <input
                        type="checkbox"
                        checked={bulkNotifyOnReceive}
                        disabled={bulkRunning || bulkNotifying}
                        onChange={(event) =>
                          setBulkNotifyOnReceive(event.target.checked)
                        }
                      />
                      Enviar mensagem a todos os moradores ao concluir o lote
                    </label>
                  </div>
                  <button
                    className="porter-secondary-button"
                    type="button"
                    disabled={bulkRunning || !units.length}
                    onClick={() => bulkInput.current?.click()}
                  >
                    Escolher fotos da galeria
                  </button>

                  {bulkItems.length > 0 && (
                    <>
                      <div className="porter-bulk-progress" role="status">
                        <span>{bulkCounts.done} registrada(s)</span>
                        <span>{bulkCounts.review} para revisar</span>
                        <span>{bulkCounts.error} com erro</span>
                        <span>{bulkCounts.pending} na fila</span>
                      </div>
                      {bulkAddressPendingCount > 0 && (
                        <label
                          className={`porter-bulk-attest${
                            bulkAddressAttested
                              ? " porter-bulk-attest-on"
                              : ""
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={bulkAddressAttested}
                            disabled={bulkRunning}
                            onChange={(event) =>
                              setBulkAddressAttested(event.target.checked)
                            }
                          />
                          <span>
                            <strong>
                              {bulkAddressPendingCount === 1
                                ? "Confiro que conferi a etiqueta marcada e que ela pertence a este condomínio."
                                : `Confiro que conferi as ${bulkAddressPendingCount} etiquetas marcadas e que elas pertencem a este condomínio.`}
                            </strong>
                            <small>
                              Cobre endereço divergente ou não confirmado. O
                              aceite fica registrado.
                            </small>
                          </span>
                        </label>
                      )}
                      <ul className="porter-bulk-list">
                        {bulkItems.map((item) => {
                          const reasons = bulkItemReasons(item);
                          return (
                            <li
                              key={item.id}
                              className={`porter-bulk-item porter-bulk-item-${item.status}`}
                            >
                              <div className="porter-bulk-item-main">
                                {item.previewUrl ? (
                                  <img
                                    className="porter-bulk-thumb"
                                    src={item.previewUrl}
                                    alt=""
                                  />
                                ) : (
                                  <span
                                    className="porter-bulk-thumb porter-bulk-thumb-empty"
                                    aria-hidden="true"
                                  >
                                    <PackageCheck size={20} />
                                  </span>
                                )}
                                <div className="porter-bulk-item-body">
                                  <div className="porter-bulk-item-head">
                                    <strong>
                                      {item.savedUnitLabel
                                        ? `Apartamento ${item.savedUnitLabel}`
                                        : item.name}
                                    </strong>
                                    <span>{bulkStatusLabel[item.status]}</span>
                                  </div>
                                  <p>{item.message}</p>
                                  {item.status === "review" && item.draft && (
                                    <p className="porter-bulk-read">
                                      {[
                                        item.draft.recipientName ||
                                          "sem nome lido",
                                        item.draft.trackingCode ||
                                          "sem rastreio",
                                        item.draft.addressVerification
                                          .status === "verified"
                                          ? "endereço confirmado"
                                          : item.draft.addressVerification
                                                .status === "mismatch"
                                            ? "endereço divergente"
                                            : "endereço não confirmado",
                                      ].join(" · ")}
                                    </p>
                                  )}
                                </div>
                              </div>
                              {item.status !== "done" && (
                                <button
                                  className="text-button porter-bulk-remove"
                                  type="button"
                                  disabled={bulkRunning}
                                  onClick={() => removeBulkItem(item.id)}
                                >
                                  Remover
                                </button>
                              )}
                              {item.status === "error" && (
                                <button
                                  className="porter-secondary-button"
                                  type="button"
                                  disabled={bulkRunning}
                                  onClick={() => void retryBulkItem(item)}
                                >
                                  Tentar novamente
                                </button>
                              )}
                              {item.status === "review" && item.draft && (
                                <div className="porter-bulk-review">
                                  <BulkUnitField
                                    units={units}
                                    blocks={blocks}
                                    value={item.draft.unitId}
                                    blockId={item.draft.blockId ?? ""}
                                    readUnitNumber={item.draft.readUnitNumber}
                                    candidates={item.draft.unitCandidates}
                                    itemId={item.id}
                                    disabled={bulkRunning}
                                    showBlock={hasBlocks}
                                    allowAnyBlock={!currentBlockId}
                                    onChange={(unitId) =>
                                      updateBulkDraft(item.id, { unitId })
                                    }
                                    onBlockChange={(blockId) => {
                                      const candidates =
                                        item.draft?.unitCandidates ?? [];
                                      const inBlock = blockId
                                        ? candidates.filter(
                                            (unit) => unit.block_id === blockId,
                                          )
                                        : candidates;
                                      const currentUnit = item.draft?.unitId;
                                      const unitId =
                                        currentUnit &&
                                        inBlock.some(
                                          (unit) => unit.id === currentUnit,
                                        )
                                          ? currentUnit
                                          : inBlock.length === 1
                                            ? inBlock[0].id
                                            : "";
                                      updateBulkDraft(item.id, {
                                        blockId,
                                        unitId,
                                      });
                                    }}
                                    onCommit={() =>
                                      focusNextBulkUnit(item.id)
                                    }
                                  />
                                  <label>
                                    Morador / destinatário (opcional)
                                    <input
                                      autoComplete="off"
                                      maxLength={120}
                                      placeholder="Nome na etiqueta"
                                      value={item.draft.recipientName}
                                      disabled={bulkRunning}
                                      onChange={(event) =>
                                        updateBulkDraft(item.id, {
                                          recipientName: event.target.value,
                                        })
                                      }
                                    />
                                  </label>
                                  <label>
                                    Rastreio (opcional)
                                    <input
                                      autoComplete="off"
                                      maxLength={120}
                                      placeholder="Código da etiqueta"
                                      value={item.draft.trackingCode}
                                      disabled={bulkRunning}
                                      onChange={(event) =>
                                        updateBulkTracking(
                                          item.id,
                                          event.target.value,
                                        )
                                      }
                                    />
                                  </label>
                                  <label>
                                    Empresa (opcional)
                                    <input
                                      autoComplete="off"
                                      maxLength={120}
                                      value={item.draft.company}
                                      disabled={bulkRunning}
                                      onChange={(event) =>
                                        updateBulkDraft(item.id, {
                                          company: event.target.value,
                                        })
                                      }
                                    />
                                  </label>
                                  <label>
                                    Entregador
                                    <input
                                      autoComplete="off"
                                      maxLength={120}
                                      placeholder="Nome de quem entregou"
                                      value={item.draft.deliveryPerson}
                                      disabled={bulkRunning}
                                      onChange={(event) =>
                                        updateBulkDraft(item.id, {
                                          deliveryPerson: event.target.value,
                                        })
                                      }
                                    />
                                    {lastDeliveryPerson &&
                                      item.draft.deliveryPerson !==
                                        lastDeliveryPerson && (
                                        <button
                                          className="text-button"
                                          type="button"
                                          disabled={bulkRunning}
                                          onClick={() =>
                                            updateBulkDraft(item.id, {
                                              deliveryPerson:
                                                lastDeliveryPerson,
                                            })
                                          }
                                        >
                                          Usar último entregador (
                                          {lastDeliveryPerson})
                                        </button>
                                      )}
                                  </label>
                                  <div
                                    className={`porter-bulk-address porter-bulk-address-${item.draft.addressVerification.status}`}
                                  >
                                    <strong>
                                      {item.draft.addressVerification.status ===
                                      "verified"
                                        ? "Endereço confirmado"
                                        : item.draft.addressVerification
                                              .status === "mismatch"
                                          ? "Endereço divergente"
                                          : "Endereço não confirmado"}
                                    </strong>
                                    <span>
                                      {
                                        item.draft.addressVerification
                                          .message
                                      }
                                    </span>
                                  </div>
                                  {item.duplicate && (
                                    <p className="porter-bulk-duplicate">
                                      {item.duplicate.unitNumber
                                        ? bulkDuplicateMessage(item.duplicate)
                                        : item.message}
                                    </p>
                                  )}
                                  {item.duplicateInQueue && (
                                    <p className="porter-bulk-duplicate">
                                      Outra foto desta fila tem o mesmo
                                      rastreio.
                                    </p>
                                  )}
                                  {(item.duplicate ||
                                    item.duplicateInQueue) && (
                                    <label className="porter-mismatch-check">
                                      <input
                                        type="checkbox"
                                        checked={item.allowDuplicate}
                                        disabled={bulkRunning}
                                        onChange={(event) =>
                                          patchBulkItem(item.id, {
                                            allowDuplicate:
                                              event.target.checked,
                                          })
                                        }
                                      />
                                      Confirmo que é outro volume com o mesmo
                                      rastreio.
                                    </label>
                                  )}
                                  <div className="porter-bulk-item-actions">
                                    <button
                                      className="porter-primary-button"
                                      type="button"
                                      disabled={
                                        bulkRunning || reasons.length > 0
                                      }
                                      onClick={() =>
                                        void saveSingleBulkItem(item)
                                      }
                                    >
                                      Salvar esta encomenda
                                    </button>
                                    <small className="porter-bulk-hint">
                                      {reasons.length
                                        ? `Falta: ${reasons.join(", ")}.`
                                        : "Pronto para salvar."}
                                    </small>
                                  </div>
                                </div>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                      {bulkNotificationMessage && (
                        <p className="porter-success">{bulkNotificationMessage}</p>
                      )}
                      {bulkManualNotifications.length > 0 && (
                        <div className="porter-bulk-manual-notifications">
                          <p>Abra cada mensagem abaixo para concluir os avisos manuais:</p>
                          {bulkManualNotifications.map((notification) => (
                            <a
                              key={`${notification.unitLabel}-${notification.link}`}
                              className="porter-whatsapp-link"
                              href={notification.link}
                              target="_blank"
                              rel="noreferrer"
                            >
                              Avisar apartamento {notification.unitLabel} ({notification.packageCount} encomenda{notification.packageCount === 1 ? "" : "s"})
                            </a>
                          ))}
                        </div>
                      )}
                      <div className="porter-bulk-actions">
                        {bulkCounts.pending > 0 && (
                          <button
                            className="porter-primary-button"
                            type="button"
                            disabled={bulkRunning || bulkNotifying}
                            onClick={() => void startBulkImport()}
                          >
                            {bulkRunning || bulkNotifying
                              ? bulkNotifying
                                ? "Enviando avisos..."
                                : "Lendo etiquetas..."
                              : `Ler ${bulkCounts.pending} foto(s)`}
                          </button>
                        )}
                        {bulkSaveableItems.length > 0 && (
                          <button
                            className="porter-primary-button"
                            type="button"
                            disabled={bulkRunning || bulkNotifying}
                            onClick={() => void saveReviewedItems()}
                          >
                            {bulkRunning || bulkNotifying
                              ? bulkNotifying
                                ? "Enviando avisos..."
                                : "Salvando..."
                              : `Salvar ${bulkSaveableItems.length} encomenda(s) revisada(s)`}
                          </button>
                        )}
                        {hasBulkDefaults && bulkCounts.review > 0 && (
                          <button
                            className="porter-secondary-button"
                            type="button"
                            disabled={bulkRunning || bulkNotifying}
                            onClick={applyBulkDefaultsToReview}
                          >
                            Aplicar entregador e empresa a todos
                          </button>
                        )}
                        {bulkDuplicatePendingCount > 0 && (
                          <button
                            className="porter-secondary-button"
                            type="button"
                            disabled={bulkRunning || bulkNotifying}
                            onClick={acceptAllBulkDuplicates}
                          >
                            Aceitar {bulkDuplicatePendingCount} duplicado(s)
                          </button>
                        )}
                        {bulkRunning ? (
                          <button
                            className="porter-secondary-button"
                            type="button"
                            onClick={() => {
                              bulkCancelled.current = true;
                            }}
                          >
                            Cancelar
                          </button>
                        ) : (
                          <button
                            className="porter-secondary-button"
                            type="button"
                            disabled={bulkNotifying}
                            onClick={clearBulkQueue}
                          >
                            Limpar fila
                          </button>
                        )}
                      </div>
                    </>
                  )}
                </section>

                <section className="porter-card porter-unit-search">
                  <div className="porter-section-heading">
                    <div>
                      <h2>Buscar apartamento</h2>
                      <p>Digite o número para consultar moradores e encomendas.</p>
                    </div>
                    <Search size={24} aria-hidden="true" />
                  </div>
                  <form
                    className="porter-search-form"
                    role="search"
                    onSubmit={handleUnitSearchSubmit}
                  >
                    <label htmlFor="porter-unit-search">Número do apartamento</label>
                    <div className="porter-search-control">
                      <input
                        id="porter-unit-search"
                        type="search"
                        inputMode="search"
                        autoComplete="off"
                        placeholder="Ex.: 901"
                        value={unitSearchQuery}
                        onChange={(event) =>
                          handleUnitSearchChange(event.target.value)
                        }
                      />
                      <button
                        className="porter-search-button"
                        type="submit"
                        disabled={!unitSearchQuery.trim()}
                      >
                        <Search size={18} aria-hidden="true" />
                        <span>Buscar</span>
                      </button>
                    </div>
                  </form>

                  {unitSearchQuery.trim() && unitSearchResults.length > 0 && (
                    <ul className="porter-search-results">
                      {unitSearchResults.map((unit) => {
                        const blockName = blocks.find(
                          (block) => block.id === unit.block_id,
                        )?.name;
                        return (
                          <li key={unit.id}>
                            <button
                              type="button"
                              aria-pressed={searchedUnitId === unit.id}
                              onClick={() => void showUnitDetails(unit)}
                            >
                              <span>
                                <strong>{unit.unit_number}</strong>
                                {blockName && <small>{blockName}</small>}
                              </span>
                              <ChevronRight size={20} aria-hidden="true" />
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                  {unitSearchQuery.trim() && unitSearchResults.length === 0 && (
                    <p className="porter-empty">
                      Nenhum apartamento autorizado encontrado com esse número.
                    </p>
                  )}
                  {matchingSearchUnits.length > UNIT_SEARCH_PAGE_SIZE && (
                    <Pagination
                      page={unitSearchPage}
                      total={matchingSearchUnits.length}
                      pageSize={UNIT_SEARCH_PAGE_SIZE}
                      onChange={setUnitSearchPage}
                      label="Páginas de apartamentos"
                      disabled={isLoadingUnitDetails}
                    />
                  )}

                  {selectedSearchUnit && (
                    <div className="porter-unit-details" aria-live="polite">
                      <div className="porter-unit-details-heading">
                        <div>
                          <h3>
                            {blocks.find(
                              (block) => block.id === selectedSearchUnit.block_id,
                            )?.name
                              ? `${blocks.find((block) => block.id === selectedSearchUnit.block_id)?.name} · `
                              : ""}
                            Apartamento {selectedSearchUnit.unit_number}
                          </h3>
                          <span>Dados deste apartamento</span>
                        </div>
                        <button
                          className="porter-clear-search"
                          type="button"
                          aria-label="Fechar dados do apartamento"
                          onClick={() => handleUnitSearchChange("")}
                        >
                          <X size={20} aria-hidden="true" />
                        </button>
                      </div>

                      {isLoadingUnitDetails ? (
                        <p className="porter-empty">Carregando os dados...</p>
                      ) : unitDetailsError ? (
                        <p className="porter-error" role="alert">
                          {unitDetailsError}
                        </p>
                      ) : (
                        <>
                          <section className="porter-unit-data-section">
                            <h4>Moradores</h4>
                            {unitResidents.length === 0 ? (
                              <p className="porter-empty">
                                Nenhum morador cadastrado neste apartamento.
                              </p>
                            ) : (
                              <ul className="porter-resident-list">
                                {unitResidents.map((resident) => (
                                  <li key={resident.id}>
                                    <strong>{resident.name || "Nome não informado"}</strong>
                                    {resident.whatsapp && (
                                      <span>WhatsApp: {resident.whatsapp}</span>
                                    )}
                                    {resident.whatsapp &&
                                      selectedSearchUnit &&
                                      (pendingUnitPackages.length > 0 ? (
                                        <a
                                          className="porter-whatsapp-link"
                                          href={packageWhatsappLink(
                                            resident.whatsapp,
                                            `o apartamento ${selectedSearchUnit.unit_number}`,
                                            resident.name ?? "",
                                            pendingUnitPackages[0]?.tracking_code ?? "",
                                          )}
                                          target="_blank"
                                          rel="noreferrer"
                                        >
                                          Avisar no WhatsApp
                                        </a>
                                      ) : (
                                        <small className="porter-notify-status">
                                          Sem encomendas para avisar
                                        </small>
                                      ))}
                                  </li>
                                ))}
                              </ul>
                            )}
                          </section>

                          <section className="porter-unit-data-section">
                            <h4>
                              Encomendas e retiradas
                              {unitTotal > 0 && (
                                <small> · {unitTotal.toLocaleString("pt-BR")} no total</small>
                              )}
                            </h4>
                            {unitPackages.length === 0 ? (
                              <p className="porter-empty">
                                Nenhuma encomenda registrada neste apartamento.
                              </p>
                            ) : (
                              <>
                                <ul className="porter-unit-package-list">
                                  {unitPackages.map((item) => (
                                    <li key={item.id}>
                                      <strong>
                                        {item.status === "received"
                                          ? "Na portaria"
                                          : "Retirada"}
                                      </strong>
                                      <span>Recebida {formatDate(item.received_at)}</span>
                                      {item.resident_name && (
                                        <span>Morador: {item.resident_name}</span>
                                      )}
                                      <span>
                                        {item.recipient_is_resident
                                          ? "Morador da unidade"
                                          : "Destinatário: outro"}
                                      </span>
                                      {item.sender && <span>Empresa: {item.sender}</span>}
                                      {item.delivery_person && (
                                        <span>Entregador: {item.delivery_person}</span>
                                      )}
                                      {item.tracking_code && (
                                        <span>Rastreio: {item.tracking_code}</span>
                                      )}
                                      {item.collected_at && (
                                        <span>
                                          Retirada {formatDate(item.collected_at)}
                                          {item.collected_by_name
                                            ? ` por ${item.collected_by_name}`
                                            : ""}
                                        </span>
                                      )}
                                      {item.status === "collected" &&
                                        (Object.prototype.hasOwnProperty.call(
                                          signatureCache,
                                          item.id,
                                        ) ? (
                                          signatureCache[item.id] ? (
                                            <img
                                              className="porter-unit-signature"
                                              src={signatureCache[item.id] as string}
                                              alt={`Assinatura da retirada de ${item.unit_number}`}
                                            />
                                          ) : (
                                            <small className="porter-notify-status">
                                              Assinatura não disponível.
                                            </small>
                                          )
                                        ) : (
                                          <button
                                            className="porter-secondary-button"
                                            type="button"
                                            onClick={() => void loadRecordSignature(item.id)}
                                          >
                                            Ver assinatura
                                          </button>
                                        ))}
                                    </li>
                                  ))}
                                </ul>
                                <Pagination
                                  page={unitPage}
                                  total={unitTotal}
                                  pageSize={RECORD_PAGE_SIZE}
                                  onChange={setUnitPage}
                                  label="Páginas de encomendas do apartamento"
                                  disabled={isLoadingUnitDetails}
                                />
                              </>
                            )}
                          </section>
                        </>
                      )}
                    </div>
                  )}
                </section>

                <nav
                  className="porter-home-actions"
                  aria-label="Consultas do porteiro"
                >
                  <button
                    type="button"
                    onClick={() => navigateToView("ledger")}
                  >
                    <BookOpen size={24} aria-hidden="true" />
                    <strong>Caderno digital</strong>
                    <small>Consultar registros recentes</small>
                  </button>
                  <button
                    type="button"
                    onClick={() => navigateToView("pending")}
                  >
                    <ClipboardList size={24} aria-hidden="true" />
                    <strong>Na portaria</strong>
                    <small>
                      {pendingCount.toLocaleString("pt-BR")} encomenda(s) aguardando retirada
                    </small>
                  </button>
                </nav>
              </>
            )}
              </>
            ) : null}

            {burstEnabled && burstStage === "setup" && (
              <div className="burst-modal-backdrop">
                <section className="burst-modal" role="dialog" aria-modal="true">
                  <h2>Recebimento em massa</h2>
                  <form onSubmit={startBurstSession}>
                    <p className="burst-question">
                      É o mesmo entregador para todos os pacotes?
                    </p>
                    <div className="burst-choice-row">
                      <label>
                        <input
                          type="radio"
                          name="burst-same-delivery"
                          checked={burstSameDelivery}
                          onChange={() => setBurstSameDelivery(true)}
                        />
                        Sim, é o mesmo
                      </label>
                      <label>
                        <input
                          type="radio"
                          name="burst-same-delivery"
                          checked={!burstSameDelivery}
                          onChange={() => setBurstSameDelivery(false)}
                        />
                        Não, muda por pacote
                      </label>
                    </div>
                    {burstSameDelivery && (
                      <div className="burst-delivery-fields">
                        <label>
                          Nome do entregador
                          <input
                            value={burstDelivery.name}
                            onChange={(event) =>
                              setBurstDelivery((current) => ({
                                ...current,
                                name: event.target.value,
                              }))
                            }
                            placeholder="Ex.: João da Silva"
                          />
                        </label>
                        <label>
                          Documento (opcional)
                          <input
                            value={burstDelivery.document}
                            onChange={(event) =>
                              setBurstDelivery((current) => ({
                                ...current,
                                document: event.target.value,
                              }))
                            }
                            placeholder="CPF, RG ou CNH"
                          />
                        </label>
                      </div>
                    )}
                    <div className="burst-modal-actions">
                      <button
                        className="porter-primary-button"
                        type="submit"
                        disabled={!units.length}
                      >
                        Iniciar recebimento
                      </button>
                      <button
                        className="porter-secondary-button"
                        type="button"
                        onClick={resetBurst}
                      >
                        Cancelar
                      </button>
                    </div>
                    {!units.length && (
                      <p className="porter-error">
                        Não há apartamentos ativos nesta portaria.
                      </p>
                    )}
                  </form>
                </section>
              </div>
            )}

            {burstEnabled &&
              (burstStage === "ready" || burstStage === "reading") && (
                <section className="porter-card burst-card">
                  <div className="burst-ready-heading">
                    <Camera size={30} aria-hidden="true" />
                    <h2>Fotografar etiqueta</h2>
                    <p>
                      A câmera nativa abre a cada pacote. A leitura confere
                      endereço, unidade, rastreio e transportadora antes de
                      registrar.
                    </p>
                  </div>
                  {burstStage === "reading" ? (
                    <div className="burst-reading" role="status">
                      <span className="burst-spinner" aria-hidden="true" />
                      <strong>Lendo etiqueta...</strong>
                      <p>{burstMessage || "Aguarde um instante."}</p>
                    </div>
                  ) : (
                    <button
                      className="burst-primary-action"
                      type="button"
                      onClick={openBurstCamera}
                    >
                      <Camera size={26} aria-hidden="true" />
                      <span>
                        <strong>Fotografar próxima encomenda</strong>
                        <small>Abre a câmera do aparelho</small>
                      </span>
                    </button>
                  )}
                  <div className="burst-footer-actions">
                    <button
                      className="porter-secondary-button"
                      type="button"
                      disabled={!burstRecords.length || burstBusy}
                      onClick={() => void finishBurst()}
                    >
                      Finalizar lote ({burstRecords.length})
                    </button>
                  </div>
                </section>
              )}

            {burstEnabled && burstStage === "confirm" && burstWork && (
              <section className="porter-card burst-card burst-confirm">
                <div className="burst-success-heading" role="status">
                  <PackageCheck size={38} aria-hidden="true" />
                  <h2>Encomenda registrada</h2>
                </div>
                {burstPreviewUrl && (
                  <div className="burst-thumb">
                    <img src={burstPreviewUrl} alt="Etiqueta lida" />
                  </div>
                )}
                <p className="burst-highlight">
                  {burstConfirmationLabel({
                    blockName:
                      blocks.find(
                        (block) =>
                          block.id ===
                          units.find(
                            (unit) => unit.id === burstWork.draft.unitId,
                          )?.block_id,
                      )?.name ?? null,
                    unitNumber:
                      units.find((unit) => unit.id === burstWork.draft.unitId)
                        ?.unit_number ?? burstWork.draft.readUnitNumber ?? "",
                    recipientName: burstWork.draft.recipientName,
                    carrier: burstWork.draft.company,
                  })}
                </p>
                <button
                  className="burst-correct-button"
                  type="button"
                  onClick={() => setBurstStage("exception")}
                >
                  <Pencil size={14} aria-hidden="true" />
                  Editar dados
                </button>
                {burstMessage && (
                  <p className="porter-warning" role="status">
                    {burstMessage}
                  </p>
                )}
                <div className="burst-action-grid">
                  <button
                    className="burst-primary-action"
                    type="button"
                    onClick={openBurstCamera}
                  >
                    <Camera size={26} aria-hidden="true" />
                    <span>
                      <strong>Outra encomenda</strong>
                      <small>Fotografar o próximo pacote</small>
                    </span>
                  </button>
                  <button
                    className="burst-secondary-action"
                    type="button"
                    disabled={burstBusy}
                    onClick={() => void finishBurst()}
                  >
                    Finalizar
                  </button>
                </div>
              </section>
            )}

            {burstEnabled && burstStage === "acknowledge" && burstWork && (
              <section className="porter-card burst-card burst-acknowledge">
                <div className="burst-alert" role="alert">
                  <AlertTriangle size={24} aria-hidden="true" />
                  <div>
                    <strong>Dados lidos. Confira o endereço.</strong>
                    <ul>
                      {burstWork.issues.map((issue) => (
                        <li key={issue.code}>{issue.message}</li>
                      ))}
                    </ul>
                  </div>
                </div>
                {burstWork.draft.ocrMessage && (
                  <p className="burst-read-detail" role="status">
                    {burstWork.draft.ocrMessage}
                  </p>
                )}
                <p className="burst-highlight">
                  {burstConfirmationLabel({
                    blockName:
                      blocks.find(
                        (block) =>
                          block.id ===
                          units.find(
                            (unit) => unit.id === burstWork.draft.unitId,
                          )?.block_id,
                      )?.name ?? null,
                    unitNumber:
                      units.find((unit) => unit.id === burstWork.draft.unitId)
                        ?.unit_number ?? burstWork.draft.readUnitNumber ?? "",
                    recipientName: burstWork.draft.recipientName,
                    carrier: burstWork.draft.company,
                  })}
                </p>
                <label className="burst-attest">
                  <input
                    type="checkbox"
                    checked={burstWork.addressAcknowledged}
                    onChange={(event) =>
                      setBurstWork((current) =>
                        current
                          ? {
                              ...current,
                              addressAcknowledged: event.target.checked,
                            }
                          : current,
                      )
                    }
                  />
                  <span>
                    Confiro que conferi fisicamente a etiqueta e o endereço
                    deste condomínio.
                  </span>
                </label>
                <div className="burst-action-grid">
                  <button
                    className="burst-primary-action"
                    type="button"
                    disabled={!burstWork.addressAcknowledged || burstBusy}
                    onClick={() => void confirmBurstAddress()}
                  >
                    <Check size={26} aria-hidden="true" />
                    <span>
                      <strong>Registrar encomenda</strong>
                      <small>Continuar no lote</small>
                    </span>
                  </button>
                  <button
                    className="burst-secondary-action"
                    type="button"
                    onClick={() => setBurstStage("exception")}
                  >
                    <Pencil size={18} aria-hidden="true" />
                    Editar dados
                  </button>
                  <button
                    className="porter-secondary-button"
                    type="button"
                    disabled={burstBusy}
                    onClick={discardBurstPhoto}
                  >
                    Descartar foto e seguir
                  </button>
                </div>
              </section>
            )}

            {burstEnabled && burstStage === "exception" && burstWork && (
              <section className="porter-card burst-card">
                <div className="burst-alert" role="alert">
                  <AlertTriangle size={24} aria-hidden="true" />
                  <div>
                    <strong>Atenção: confira os campos abaixo</strong>
                    <ul>
                      {burstWork.issues.map((issue) => (
                        <li key={issue.code}>{issue.message}</li>
                      ))}
                    </ul>
                  </div>
                </div>
                {burstWork.draft.ocrMessage && (
                  <p className="burst-read-detail" role="status">
                    {burstWork.draft.ocrMessage}
                  </p>
                )}
                {burstWork.suggestion && (
                  <button
                    className="burst-suggestion"
                    type="button"
                    onClick={() =>
                      updateBurstDraft({
                        unitId: burstWork.suggestion?.unitId ?? "",
                      })
                    }
                  >
                    <Check size={18} aria-hidden="true" />
                    <span>
                      <strong>Sugestão: apartamento provável</strong>
                      <small>{burstWork.suggestion.reason}</small>
                    </span>
                  </button>
                )}
                <form
                  className="burst-form"
                  onSubmit={(event) => void submitBurstCorrection(event)}
                >
                  <div
                    className={`burst-field${
                      burstWork.issues.some((issue) => issue.field === "unitId")
                        ? " burst-field-invalid"
                        : ""
                    }`}
                  >
                    <BulkUnitField
                      units={units}
                      blocks={blocks}
                      value={burstWork.draft.unitId}
                      blockId={burstWork.draft.blockId}
                      readUnitNumber={burstWork.draft.readUnitNumber}
                      candidates={burstWork.draft.unitCandidates}
                      itemId="burst-correction"
                      showBlock={hasBlocks}
                      allowAnyBlock={!hasBlocks}
                      onChange={(unitId) => {
                        const unit = units.find((candidate) => candidate.id === unitId);
                        updateBurstDraft({
                          unitId,
                          blockId: unit?.block_id ?? burstWork.draft.blockId,
                        });
                      }}
                      onBlockChange={(blockId) =>
                        updateBurstDraft({
                          blockId,
                          unitId: "",
                        })
                      }
                      onCommit={() => undefined}
                    />
                  </div>
                  <label
                    className={`burst-field${
                      burstWork.issues.some(
                        (issue) => issue.field === "deliveryPerson",
                      )
                        ? " burst-field-invalid"
                        : ""
                    }`}
                  >
                    Entregador
                    <input
                      value={burstWork.draft.deliveryPerson}
                      onChange={(event) =>
                        updateBurstDraft({ deliveryPerson: event.target.value })
                      }
                    />
                  </label>
                  <label
                    className={`burst-field${
                      burstWork.issues.some((issue) => issue.field === "company")
                        ? " burst-field-invalid"
                        : ""
                    }`}
                  >
                    Transportadora
                    <input
                      value={burstWork.draft.company}
                      onChange={(event) =>
                        updateBurstDraft({ company: event.target.value })
                      }
                    />
                  </label>
                  <label
                    className={`burst-field${
                      burstWork.issues.some(
                        (issue) => issue.field === "trackingCode",
                      )
                        ? " burst-field-invalid"
                        : ""
                    }`}
                  >
                    Código de rastreio
                    <input
                      value={burstWork.draft.trackingCode}
                      onChange={(event) =>
                        updateBurstDraft({ trackingCode: event.target.value })
                      }
                    />
                  </label>
                  <label className="burst-field">
                    Nome do destinatário
                    <input
                      value={burstWork.draft.recipientName}
                      onChange={(event) =>
                        updateBurstDraft({ recipientName: event.target.value })
                      }
                    />
                  </label>
                  <label className="burst-checkbox-field">
                    <input
                      type="checkbox"
                      checked={burstWork.draft.recipientIsResident}
                      onChange={(event) =>
                        updateBurstDraft({
                          recipientIsResident: event.target.checked,
                        })
                      }
                    />
                    O destinatário é morador da unidade
                  </label>
                  {burstWork.issues.some((issue) => issue.field === "address") && (
                    <label className="burst-attest">
                      <input
                        type="checkbox"
                        checked={burstWork.addressAcknowledged}
                        onChange={(event) =>
                          setBurstWork((current) =>
                            current
                              ? {
                                  ...current,
                                  addressAcknowledged: event.target.checked,
                                }
                              : current,
                          )
                        }
                      />
                      <span>
                        Confiro que conferi fisicamente a etiqueta e o endereço
                        deste condomínio.
                      </span>
                    </label>
                  )}
                  {burstWork.duplicate && (
                    <label className="burst-attest">
                      <input
                        type="checkbox"
                        checked={burstWork.duplicateAcknowledged}
                        onChange={(event) =>
                          setBurstWork((current) =>
                            current
                              ? {
                                  ...current,
                                  duplicateAcknowledged: event.target.checked,
                                }
                              : current,
                          )
                        }
                      />
                      <span>
                        Confiro que o código de rastreio já existe, mas conferi a
                        etiqueta e desejo registrar este volume assim mesmo.
                      </span>
                    </label>
                  )}
                  <div className="burst-form-actions">
                    <button
                      className="porter-primary-button"
                      type="submit"
                      disabled={burstBusy}
                    >
                      {burstBusy ? "Salvando..." : "Confirmar e continuar"}
                    </button>
                    <button
                      className="porter-secondary-button"
                      type="button"
                      disabled={burstBusy}
                      onClick={discardBurstPhoto}
                    >
                      Descartar foto
                    </button>
                  </div>
                </form>
              </section>
            )}

            {burstEnabled && burstStage === "finished" && (
              <section className="porter-card burst-card burst-finished">
                <div className="burst-success-heading" role="status">
                  <Check size={40} aria-hidden="true" />
                  <h2>Lote finalizado</h2>
                </div>
                <p>{burstMessage}</p>
                <div className="burst-summary-grid">
                  <div>
                    <strong>{burstSummary?.totalPackages ?? burstRecords.length}</strong>
                    <span>encomendas registradas</span>
                  </div>
                  <div>
                    <strong>{burstSummary?.unitsNotified ?? 0}</strong>
                    <span>apartamentos notificados</span>
                  </div>
                  <div>
                    <strong>{burstSummary?.unitsWithoutWhatsapp.length ?? 0}</strong>
                    <span>sem WhatsApp cadastrado</span>
                  </div>
                </div>
                {!!burstSummary?.unitsWithoutWhatsapp.length && (
                  <ul className="burst-without-list">
                    {burstSummary.unitsWithoutWhatsapp.map((unit) => (
                      <li key={unit.unitId ?? unit.unitLabel}>
                        {unit.unitLabel} — {unit.packageCount} encomenda(s)
                      </li>
                    ))}
                  </ul>
                )}
                {!!burstSummary?.groups.some(
                  (group) => group.channel === "whatsapp_link",
                ) && (
                  <div className="burst-manual-notifications">
                    <p>Mensagens consolidadas (abra para enviar pelo WhatsApp):</p>
                    {burstSummary.groups
                      .filter((group) => group.channel === "whatsapp_link")
                      .map((group) => (
                      <a
                        key={group.notificationId}
                        className="porter-whatsapp-link"
                        href={whatsappLink(group.recipient, group.message)}
                        target="_blank"
                        rel="noreferrer"
                      >
                        Avisar {group.unitLabel} ({group.packageCount} encomenda(s))
                      </a>
                    ))}
                  </div>
                )}
                <div className="burst-footer-actions">
                  <button
                    className="porter-primary-button"
                    type="button"
                    onClick={resetBurst}
                  >
                    Novo recebimento
                  </button>
                </div>
              </section>
            )}
          </>
        )}

        {activeView !== "home" && (
          <section className="porter-card">
            <div className="porter-section-heading">
              <div>
                <h2>
                  {activeView === "pending" ? "Na portaria" : "Caderno digital"}
                </h2>
                <p>
                  {activeView === "pending"
                    ? `${pendingCount.toLocaleString("pt-BR")} encomenda(s) aguardando retirada.`
                    : "Consulte os registros por gaveta de apartamento."}
                </p>
              </div>
              <button
                className="porter-back-button"
                type="button"
                onClick={returnToHome}
              >
                <ArrowLeft size={18} aria-hidden="true" />
                Início
              </button>
            </div>

            {activeView === "pending" && collectionBaseId && batchBase && (
              <form
                className="porter-collection-form"
                onSubmit={handleCollection}
                role="dialog"
                aria-modal="true"
                aria-labelledby="collection-signature-title"
              >
                <h3 id="collection-signature-title">Retirada em lote</h3>
                <p>
                  {batchBase.block_name
                    ? `${batchBase.block_name} · `
                    : ""}
                  Apartamento {batchBase.unit_number}. Todos os pacotes
                  pendentes deste apartamento vêm marcados. Desmarque os que não
                  foram retirados.
                </p>
                <ul className="porter-batch-list">
                  {batchCandidates.map((candidate) => (
                    <li key={candidate.id}>
                      <label>
                        <input
                          type="checkbox"
                          checked={selectedCollectionIds.includes(candidate.id)}
                          disabled={savingCollection}
                          onChange={() => toggleCollectionId(candidate.id)}
                        />
                        <span>
                          <strong>{candidate.sender || "Encomenda"}</strong>
                          <small>
                            {candidate.tracking_code || "Sem rastreio"} ·{" "}
                            {formatDate(candidate.received_at)}
                          </small>
                        </span>
                      </label>
                    </li>
                  ))}
                </ul>
                <p className="porter-batch-count">
                  {selectedCollectionIds.length} de {batchCandidates.length}{" "}
                  selecionado(s). A mesma assinatura e o mesmo horário serão
                  gravados em todos os selecionados.
                </p>
                <label>
                  Nome de quem está retirando
                  <input
                    required
                    maxLength={120}
                    autoComplete="off"
                    value={collectionName}
                    onChange={(event) => setCollectionName(event.target.value)}
                  />
                </label>
                <div className="porter-signature-pad">
                  <canvas
                    ref={signatureCanvas}
                    width={600}
                    height={300}
                    aria-label="Espaço para o morador assinar"
                    onPointerDown={drawSignature}
                    onPointerMove={drawSignature}
                    onPointerUp={(event) => {
                      if (
                        event.currentTarget.hasPointerCapture(event.pointerId)
                      ) {
                        event.currentTarget.releasePointerCapture(
                          event.pointerId,
                        );
                      }
                    }}
                    onPointerCancel={(event) => {
                      if (
                        event.currentTarget.hasPointerCapture(event.pointerId)
                      ) {
                        event.currentTarget.releasePointerCapture(
                          event.pointerId,
                        );
                      }
                    }}
                  />
                  {!hasSignature && (
                    <span>Assine aqui usando o dedo</span>
                  )}
                </div>
                <button
                  className="porter-secondary-button porter-clear-signature-button"
                  type="button"
                  onClick={clearSignature}
                  disabled={!hasSignature || savingCollection}
                >
                  Apagar e assinar novamente
                </button>
                <label className="porter-confirmation-check">
                  <input
                    type="checkbox"
                    checked={porterConfirmed}
                    onChange={(event) =>
                      setPorterConfirmed(event.target.checked)
                    }
                  />
                  Confirmo que presenciei a retirada e a assinatura do morador.
                </label>
                <div className="porter-collection-actions">
                  <button
                    className="porter-primary-button"
                    disabled={
                      savingCollection ||
                      !selectedCollectionIds.length ||
                      !hasSignature ||
                      !porterConfirmed
                    }
                  >
                    {savingCollection
                      ? "Salvando..."
                      : `Confirmar retirada de ${selectedCollectionIds.length} encomenda(s)`}
                  </button>
                  <button
                    className="porter-secondary-button"
                    type="button"
                    onClick={cancelCollection}
                    disabled={savingCollection}
                  >
                    Cancelar
                  </button>
                </div>
              </form>
            )}

            {activeView === "ledger" && account ? (
              <PackageNotebook
                key={`${currentPortaria?.id ?? "sem-portaria"}:${portariaViewToken}`}
                buildings={[
                  {
                    id: account.condominium_id,
                    name: condominium?.name ?? "Meu condomínio",
                  },
                ]}
                initialFilters={{ blockId: currentBlockId }}
              />
            ) : (
              <>
                {visiblePackages.length === 0 ? (
                  <p className="porter-empty">
                    Nenhuma encomenda aguardando retirada.
                  </p>
                ) : (
                  <ul className="porter-package-list">
                {visiblePackages.map((item) => (
                  <li key={item.id}>
                    <div className="porter-package-info">
                      <strong>
                        {item.block_name ? `${item.block_name} · ` : ""}
                        {item.unit_number}
                      </strong>
                      {item.is_damaged && (
                        <span className="porter-damaged-badge">
                          <AlertTriangle size={14} aria-hidden="true" />
                          Avariado
                        </span>
                      )}
                      <span>{item.resident_name || "Morador não cadastrado"}</span>
                      <small>
                        {item.recipient_is_resident
                          ? "Morador da unidade"
                          : "Destinatário: outro"}
                      </small>
                      <small>Recebida {formatDate(item.received_at)}</small>
                      {item.sender && <small>{item.sender}</small>}
                      {item.tracking_code && (
                        <small>Rastreio: {item.tracking_code}</small>
                      )}
                      {item.status === "collected" && (
                        <small>
                          Retirada{" "}
                          {item.collected_at ? formatDate(item.collected_at) : ""}
                          {item.collected_by_name
                            ? ` por ${item.collected_by_name}`
                            : ""}
                        </small>
                      )}
                    </div>
                    {item.status === "received" && (
                      <div className="porter-notify-block">
                        {item.last_notified_at ? (
                          <small className="porter-notify-status porter-notify-status-sent">
                            ✅ Morador avisado em {formatDate(item.last_notified_at)}
                          </small>
                        ) : (
                          <>
                            <small className="porter-notify-status porter-notify-status-pending">
                              Morador ainda não avisado
                            </small>
                            <button
                              className="porter-secondary-button"
                              type="button"
                              disabled={notifyingId === item.id}
                              onClick={() => void notifyPackage(item.id)}
                            >
                              {notifyingId === item.id
                                ? "Enviando..."
                                : "Avisar morador"}
                            </button>
                          </>
                        )}
                      </div>
                    )}
                    {item.status === "received" && (
                      <button
                        className="porter-collection-button"
                        type="button"
                        onClick={() => openCollection(item)}
                      >
                        {collectionBaseId &&
                        selectedCollectionIds.includes(item.id)
                          ? "Selecionado para retirada"
                          : "Registrar retirada"}
                      </button>
                    )}
                  </li>
                ))}
                  </ul>
                )}
                <Pagination
                  page={safePendingPage}
                  total={pendingPackages.length}
                  pageSize={RECORD_PAGE_SIZE}
                  onChange={setPendingPage}
                  label="Páginas de encomendas"
                />
              </>
            )}
          </section>
        )}
      </div>

      <AccessExpiredNotice
        open={supportNoticeOpen}
        onClose={() => setSupportNoticeOpen(false)}
      />
    </main>
  );
}
