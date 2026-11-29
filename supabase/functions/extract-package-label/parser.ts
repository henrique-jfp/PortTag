/**
 * Parser determinístico da etiqueta, porta do mesmo conjunto de regras medido
 * em scripts/label-reports/engine-test/parser.mjs.
 *
 * Rastreio e transportadora são lidos do texto inteiro (1º voto). Nome, unidade,
 * bloco e endereço vêm do bloco do destinatário, para não confundir com o
 * remetente. A IA entra depois apenas como 2º voto nos campos em branco.
 *
 * As regex publicadas no Label Lab podem substituir apenas os quatro campos
 * não determinísticos. CEP, logradouro e número nunca são passados para elas.
 */

import { carrierValues } from "./carrier.ts";

const strongTrackingPatterns: Array<[string, RegExp]> = [
  // Regra publicada no Label Lab v1 (artefato label-lab-rules/v1): o código de
  // entrega de 6 dígitos vem logo depois de "CODIGO DE ENTREGA".
  ["Shippify", /CODIGO DE ENTREGA\s*(\d{6})/i],
  ["Correios", /\b[A-Z]{2}[\s-]*\d{3}[\s-]*\d{3}[\s-]*\d{3}[\s-]*[A-Z]{2}\b/i],
  ["Amazon", /\bTBR[\s-]*\d{9,12}\b/i],
  ["Amazon", /\bAMZC[\s-]*\d{9}[\s-]*[A-Z]{2}\b/i],
  ["Shopee", /\bBR[\s-]*\d{12}[\s-]*[A-Z0-9]\b/i],
  ["Anjun", /\bAJ[\s-]*\d{15}\b/i],
  ["J&T Express", /\b(?:999|888)\d{12}\b/i],
];

const weakNumericTrackingPatterns: Array<[string, RegExp]> = [
  ["iMile", /\b\d{13,14}\b/],
  ["Mercado Livre", /\b\d{11}\b/],
];

const nonTrackingLinePattern =
  /\b(?:cpf|cnpj|tel(?:efone)?|fone|cel(?:ular)?|whatsapp|pedido|order|venda|contrato|chave\s+de\s+acesso|danfe|nota\s+fiscal|nfe|cep|rg|ie)\b/i;

/**
 * O nome impresso vence a dedução pelo formato do código. Sem isto, um rótulo
 * Jadlog com código de 11 dígitos virava "Mercado Livre" e um rótulo Mercado
 * Livre com código de 13 dígitos virava "iMile".
 */
const carrierNamePatterns: Array<[string, RegExp]> = [
  ["Correios", /\b(?:correios|sedex)\b/i],
  ["Amazon", /\bamazon\b/i],
  ["Shopee", /\b(?:shopee|spx)\b/i],
  ["Anjun", /\banjun\b/i],
  ["J&T Express", /\bj\s*&\s*t(?:\s*express)?\b/i],
  ["iMile", /\bimile\b/i],
  ["Mercado Livre", /\b(?:mercado\s*livre|meli|ml)\b/i],
  ["Jadlog", /\bjadlog\b/i],
  ["Total Express", /\btotal\s*express\b/i],
  // Mesma regra publicada no Label Lab v1: "TRANSP: SHIPPIFY TECNOLOGIA LTDA".
  ["Shippify", /TRANSP:\s*SHIPPIFY\b/i],
];

function findCarrierFromName(text: string) {
  for (const [carrier, pattern] of carrierNamePatterns) {
    if (pattern.test(text)) return carrier;
  }
  return "";
}

function findTracking(text: string) {
  const carrierFromName = findCarrierFromName(text);
  for (const [carrier, pattern] of strongTrackingPatterns) {
    const match = text.match(pattern);
    if (match) {
      return {
        carrier: carrierFromName || carrier,
        // Regras com grupo de captura devolvem só o valor desejado, sem o
        // rótulo ("CODIGO DE ENTREGA 048888" -> "048888").
        code: (match[1] ?? match[0]).replace(/[\s-]/g, "").toUpperCase(),
      };
    }
  }

  // Padrões só numéricos (11 ou 13-14 dígitos) nunca podem vir de linhas de
  // CPF, telefone, pedido ou chave de NF-e. Em etiquetas desconhecidas (sem
  // transportadora identificada), só aceitamos se o número estiver isolado na
  // linha — evitando capturar lixo e deixando o leitor de barcode/QR atuar.
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (const [carrier, pattern] of weakNumericTrackingPatterns) {
    for (const line of lines) {
      if (nonTrackingLinePattern.test(line)) continue;
      if (!carrierFromName && !/^(?:[A-Z]-)?\d{11,14}$/i.test(line)) continue;
      const match = line.match(pattern);
      if (match) {
        return {
          carrier: carrierFromName || carrier,
          code: match[0].replace(/[\s-]/g, "").toUpperCase(),
        };
      }
    }
  }

  // Etiquetas de transportadoras regionais / ERPs frequentemente imprimem o
  // rastreio isolado em uma linha com hífen (ex.: "18-558491642"). Rejeitamos
  // CEP (5-3), telefone celular com DDD (2 dígitos + hífen + 9 + 8 dígitos) e
  // linhas rotuladas como CPF/telefone/pedido.
  for (const line of lines) {
    if (nonTrackingLinePattern.test(line)) continue;
    if (!/^\d{2,4}-\d{6,11}$/.test(line)) continue;
    if (/^\d{2}-9\d{8}$/.test(line)) continue;
    const compact = line.replace(/-/g, "");
    if (compact.length >= 10 && compact.length <= 14) {
      return {
        carrier: carrierFromName,
        code: compact,
      };
    }
  }
  return { carrier: carrierFromName, code: "" };
}

/** CEP completo: 8 dígitos, com ou sem hífen. Evita fragmentos de "Order ID". */
const cepPattern = /\b(?:\d{5}-\d{3}|\d{8})\b/g;

const cepSenderLine =
  /\b(?:remetente|remetent|sender|shipper|ship\s*from|origem|source|vendedor|emitente)\b/i;
/** Bloco logístico da Amazon, empresas e campos de rota não são endereço de entrega. */
const cepLogisticsLine =
  /\b(?:cajamar|via\s*de\s*acesso|galp[aã]o|rodovia|rod\.?|km|nts|aft|fc|xfc|xcv|sorter|fulfillment|centro\s*de\s*distribui[çc][aã]o|oversize|cycle|lrj|cgh|srj|frj|empresarial|log[ií]stic[ao]|distribuidora|ltda|cnpj|eireli|importados)\b/i;
const cepDestinationLine =
  /\b(?:cep|endere[çcg]o|destino|destinat[aá]r|ship\s*to|deliver\s*to|consignat[aá]ri[oa]|cidade\s+de\s+destino)\b/i;
const cepCountryLine = /\b(?:brasil|brazil)\b/i;
const cepStateToken =
  /\b(?:ac|al|ap|am|ba|ce|df|es|go|ma|mt|ms|mg|pa|pb|pr|pe|pi|rj|rn|rs|ro|rr|sc|sp|se|to)\b/i;
/** Amazon também imprime o CEP de entrega como "R 22041012". */
const cepShorthandLine = /^\s*r\s*\d{5}-?\d{3}\s*$/i;
const shopeeFooterPattern = /\b(?:envio\s+previsto|danfe\s+simplificado)\b/i;
const orderOrTrackingLinePattern =
  /\b(?:pedido|order\s*id|tbr\d{9,12}|br\d{12}[a-z0-9])\b/i;

function formatCep(raw: string) {
  const digits = raw.replace(/\D/g, "");
  return `${digits.slice(0, 5)}-${digits.slice(5)}`;
}

type CepSelection = {
  value: string;
  lineIndex: number;
  distinctCount: number;
  confident: boolean;
};

/**
 * Escolhe o CEP por contexto (incluindo linhas vizinhas), nunca pelo primeiro
 * da etiqueta. Etiquetas da Amazon e do Mercado Livre imprimem o CEP do centro
 * de distribuição antes do CEP de entrega; etiquetas da Shopee imprimem o CEP
 * do remetente abaixo do destinatário e às vezes o OCR perde o cabeçalho
 * branco-no-preto "DESTINATÁRIO"/"REMETENTE".
 */
function selectCep(text: string, recipientName = ""): CepSelection {
  const lines = text.split(/\r?\n/);
  const senderLine = lines.findIndex((line) => cepSenderLine.test(line));
  const destHeaderLine = lines.findIndex((line) =>
    /destinat[aá]r|ship\s*to|deliver\s*to|consignat[aá]ri[oa]/i.test(line),
  );
  const recipientLine = recipientName
    ? lines.findIndex((line) => line.includes(recipientName))
    : -1;
  const orderLine = lines.findIndex((line) =>
    orderOrTrackingLinePattern.test(line),
  );

  const candidates = lines.flatMap((line, lineIndex) =>
    Array.from(line.matchAll(cepPattern), (match) => ({
      value: formatCep(match[0]),
      line,
      lineIndex,
    })),
  );
  if (candidates.length === 0) {
    return { value: "", lineIndex: -1, distinctCount: 0, confident: false };
  }

  const occurrences = new Map<string, number>();
  for (const candidate of candidates) {
    occurrences.set(
      candidate.value,
      (occurrences.get(candidate.value) ?? 0) + 1,
    );
  }

  let best = candidates[0];
  let bestScore = Number.NEGATIVE_INFINITY;
  let secondScore = Number.NEGATIVE_INFINITY;
  const scoredByValue = new Map<string, number>();

  for (const candidate of candidates) {
    const prevContext = lines
      .slice(Math.max(0, candidate.lineIndex - 2), candidate.lineIndex + 1)
      .join(" ");
    const nextContext = lines
      .slice(candidate.lineIndex + 1, Math.min(lines.length, candidate.lineIndex + 3))
      .join(" ");

    let score = 0;
    if (senderLine >= 0 && candidate.lineIndex >= senderLine) score -= 14;
    if (cepSenderLine.test(prevContext)) score -= 12;
    if (cepLogisticsLine.test(candidate.line)) score -= 10;
    else if (cepLogisticsLine.test(prevContext)) score -= 7;
    if (shopeeFooterPattern.test(nextContext)) score -= 10;
    // Na Shopee, o bloco do destinatário vem antes de "Pedido:" / rastreio BR...
    // e o remetente vem depois.
    if (
      orderLine >= 0 &&
      candidate.lineIndex > orderLine &&
      /^(?:cep\b|.*\bcep\b)/i.test(candidate.line)
    ) {
      score -= 6;
    }

    if (
      destHeaderLine >= 0 &&
      candidate.lineIndex > destHeaderLine &&
      (senderLine < 0 || candidate.lineIndex < senderLine)
    ) {
      score += 8;
    }
    if (cepDestinationLine.test(candidate.line)) score += 6;
    else if (cepDestinationLine.test(prevContext)) score += 3;
    if (cepCountryLine.test(candidate.line)) score += 5;
    if (cepStateToken.test(candidate.line)) score += 2;
    if (cepShorthandLine.test(candidate.line)) score += 5;
    if (
      recipientLine >= 0 &&
      candidate.lineIndex > recipientLine &&
      candidate.lineIndex <= recipientLine + 5
    ) {
      score += 4;
    }
    score += Math.min(4, ((occurrences.get(candidate.value) ?? 1) - 1) * 2);

    const prevBestForValue = scoredByValue.get(candidate.value);
    if (prevBestForValue === undefined || score > prevBestForValue) {
      scoredByValue.set(candidate.value, score);
    }

    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }

  const distinctScores = [...scoredByValue.values()].sort((a, b) => b - a);
  secondScore = distinctScores[1] ?? Number.NEGATIVE_INFINITY;
  const distinctCount = occurrences.size;
  const confident =
    distinctCount === 1
      ? bestScore > -6
      : destHeaderLine >= 0 || bestScore - secondScore >= 5;

  return {
    value: best.value,
    lineIndex: best.lineIndex,
    distinctCount,
    confident,
  };
}

function normalizeForCheck(value: string) {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Palavras que indicam endereço, remetente, empresa ou rótulo de etiqueta —
 * nunca nome de pessoa. Como o texto é normalizado antes (sem pontuação),
 * abreviações como "Av.", "R." e "Rod." são capturadas sem depender de `\b`
 * após ponto literal.
 */
const addressKeywords =
  /\b(?:rua|avenida|alameda|travessa|estrada|via|acesso|rodovia|km|praca|largo|logradouro|bairro|cep|apto|apt|ap|apartamento|bloco|torre|complemento|comlemento|complemto|complmento|endereco|enderego|remetente|remetent|origem|sender|shipper|vendedor|emitente|telefone|celular|whatsapp|cnpj|cpf|ltda|eireli|comercio|importados|logistica|transportes|distribuidora|empresarial|galpao|condominio|edificio|loteamento|distrito|parque|mercado|livre|shopee|amazon|correios|sedex|danfe|nota|fiscal|pedido|venda|entrega|envio|previsto|chave|assinatura|recebedor)\b/;

/** Abreviações de logradouro só no início da linha ("R. Exemplo", "Av Paulista"). */
const leadingStreetAbbreviation =
  /^(?:r|av|rod|al|tv|estr|jd|vl|pca|lgo)\b/;

/** "Cajamar SP" e "Rio de Janeiro RJ" são linhas de cidade, não de pessoa. */
const cityStateLine =
  /\b(?:brasil|brazil|ac|al|ap|am|ba|ce|df|es|go|ma|mt|ms|mg|pa|pb|pr|pe|pi|rj|rn|rs|ro|rr|sc|sp|se|to)$/;

/** Códigos de centro de distribuição da Amazon não são nome de morador. */
const logisticsMarkers =
  /\b(?:nts|aft|fc|xfc|xcv|sorter|fulfillment|centro de distribuicao|galpao|oversize|cycle|lrj|cgh|srj|frj)\b/;
const nameConnectors = /^(?:e|de|da|do|das|dos)$/i;

/**
 * Rejeita palavras deformadas por ruído de OCR (ex.: "IlI", "lll", "aBc",
 * símbolos de código de barras). Aceita Title Case, ALL CAPS, all lower e
 * prefixos como "d'Ávila" ou "McDonald".
 */
function isPlausibleNameToken(token: string) {
  if (!/^[A-Za-zÀ-ÿ]+(?:['-][A-Za-zÀ-ÿ]+)*$/.test(token)) return false;
  if (/(.)\1{2,}/i.test(token)) return false;
  if (/^[ilI]{2,}$/.test(token)) return false;

  const isAllUpper = token === token.toLocaleUpperCase("pt-BR");
  const isAllLower = token === token.toLocaleLowerCase("pt-BR");
  const isTitleCase =
    /^[A-ZÀ-Þ][a-zà-ÿ]+(?:['-][A-ZÀ-Þa-zà-ÿ][a-zà-ÿ]+)*$/.test(token) ||
    /^(?:Mc|Mac|D'|De)[A-ZÀ-Þ][a-zà-ÿ]+$/.test(token);
  if (!isAllUpper && !isAllLower && !isTitleCase) return false;

  return true;
}

export function cleanRecipient(candidate: string) {
  const name = candidate
    .replace(
      /^.*(?:destinat[aá]ri[oa]s?|ship\s*to|deliver\s*to|consignat[aá]ri[oa])\s*:?\s*/i,
      "",
    )
    .replace(/^\s*(?:nome|cliente)\s*[:-]\s*/i, "")
    .replace(/\([^)]*\)/g, "")
    .replace(
      /\s+(?:rua|r\.|avenida|av\.|alameda|travessa|estrada|via|acesso|rodovia|rod\.|km|logradouro|bairro|cep|apto|apartamento|bloco|complemento|endere[çcg]o)\b.*$/i,
      "",
    )
    .replace(/\s+\d.*$/, "")
    .replace(/\s+/g, " ")
    .trim();
  const tokens = name.split(" ").filter(Boolean);
  if (tokens.length < 2 || tokens.length > 8 || /\d/.test(name)) return "";
  if (tokens.some((token) => !isPlausibleNameToken(token))) return "";

  const normalized = normalizeForCheck(name);
  if (addressKeywords.test(normalized)) return "";
  if (leadingStreetAbbreviation.test(normalized)) return "";
  if (cityStateLine.test(normalized)) return "";
  if (logisticsMarkers.test(normalized)) return "";

  const meaningful = tokens.filter((token) => !nameConnectors.test(token));
  if (meaningful.length < 2) return "";
  // Siglas curtas em caixa alta ou tokens sem vogal ("XCV", "NTS", "FRJ") não
  // são nome de pessoa.
  if (meaningful.some((token) => /^[A-Z]{1,3}$/.test(token))) return "";
  if (meaningful.some((token) => token.length < 2 || !/[aeiouáéíóúâêîôûãõy]/i.test(token))) {
    return "";
  }
  return name;
}

function findRecipientInSection(text: string): {
  value: string;
  confident: boolean;
} {
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  const anchor = lines.findIndex((line) =>
    /destinat[aá]r|ship\s*to|deliver\s*to|consignat[aá]ri[oa]/i.test(line),
  );
  if (anchor >= 0) {
    for (const candidate of lines.slice(anchor, anchor + 4)) {
      const name = cleanRecipient(candidate);
      if (name) return { value: name, confident: true };
    }
    return { value: "", confident: false };
  }

  // Etiqueta do Mercado Livre não escreve "destinatário". Nela o nome vem
  // logo acima de "Endereço:" (mesmo se o OCR errar cedilha ou juntar algo na
  // mesma linha).
  const addressAnchor = lines.findIndex((line) =>
    /\bendere[çcg]o\s*:/i.test(line),
  );
  if (addressAnchor > 0) {
    for (
      let index = addressAnchor - 1;
      index >= Math.max(0, addressAnchor - 3);
      index -= 1
    ) {
      const name = cleanRecipient(lines[index]);
      if (name) return { value: name, confident: true };
    }
  }

  for (const candidate of lines.slice(0, 10)) {
    const name = cleanRecipient(candidate);
    if (name) return { value: name, confident: false };
  }
  return { value: "", confident: false };
}

function findUnit(text: string) {
  // Etiquetas do Mercado Livre identificam a unidade como "complemento:307".
  // O OCR também costuma perder uma leitura da palavra ("comlemento"), então
  // as variantes conhecidas entram aqui como âncora determinística.
  const match = text.match(
    /\b(?:apto|apartamento|apt|ap|depto|departamento|unidade|casa|complemento|comlemento|complemto|complmento|compl)\.?\s*[:#=-]?\s*([0-9]+[a-z]?)/i,
  );
  return match ? match[1].toUpperCase() : "";
}

function findBlock(text: string) {
  // O lookahead impede que "BLOCH" seja lido como "BL" + "OCH".
  const match = text.match(
    /\b(?:bloco|bl|torre)(?![a-z])\.?\s*[:#-]?\s*([a-z0-9]+)/i,
  );
  return match ? match[1].toUpperCase() : "";
}

function findStreetLine(text: string) {
  const lines = text.split(/\r?\n/);
  // Linha rotulada "Endereço:" sempre vence (no Mercado Livre, a avenida/rua
  // do vendedor pode aparecer logo acima dentro da janela).
  const labeled = lines.find((line) => /\bendere[çcg]o\s*:/i.test(line));
  if (labeled) return labeled;
  const strong =
    /(?:\b(?:rua|avenida|alameda|travessa|estrada|pra[çc]a|largo)\b|\b(?:av|r)\.(?:\s|$)|\b(?:av|r)\s+[A-Za-zÀ-ÿ])/i;
  const weak = /\b(?:via|acesso|rodovia|rod\.?)\b/i;
  return lines.find((line) => strong.test(line)) ?? lines.find((line) => weak.test(line));
}

function findStreet(text: string) {
  const line = findStreetLine(text);
  if (!line) return "";
  if (/\bendere[çcg]o\s*:/i.test(line)) {
    return line
      .replace(/^.*?\bendere[çcg]o\s*:\s*/i, "")
      .replace(/[,\n].*$/, "")
      .replace(/\d.*$/, "")
      .replace(/[.,;:\s]+$/g, "")
      .trim();
  }
  const match = line.match(
    /\b(rua|avenida|av\.?|alameda|travessa|estrada|pra[çc]a|largo|via|acesso|rodovia|rod\.?|r\.?)\s+([^\d,\n]+)/i,
  );
  if (!match) return "";
  return `${match[1].replace(/\./g, "")} ${match[2].trim()}`
    .replace(/[.,;:]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function findStreetNumber(text: string) {
  const line = findStreetLine(text);
  if (!line) return "";
  const afterStreet = line.replace(
    /^.*?\b(?:rua|avenida|av\.?|alameda|travessa|estrada|pra[çc]a|largo|via|acesso|rodovia|rod\.?|r\.?|endere[çcg]o)\b[^0-9]*/i,
    "",
  );
  const match = afterStreet.match(/\b(\d+[a-z]?)\b/i);
  return match ? match[1].toUpperCase() : "";
}

/**
 * Recorte do destinatário:
 * 1) Do âncora "DESTINATÁRIO"/"SHIP TO" até "REMETENTE"/"SENDER";
 * 2) Sem âncora explícito, mas com "Endereço:" / "Cidade de destino:" (ML):
 *    janela ao redor do bloco de destino, excluindo o bloco do vendedor acima;
 * 3) Sem âncora explícito, mas com bloco de remetente/CEP acima do CEP de
 *    destino (Amazon de qualquer CD): recorta a partir da linha seguinte ao
 *    CEP do remetente (pulando "BR" isolado).
 */
export function destinationText(text: string) {
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  const anchor = lines.findIndex((line) =>
    /destinat[aá]r|ship\s*to|deliver\s*to|consignat[aá]ri[oa]/i.test(line),
  );
  if (anchor >= 0) {
    const sender = lines.findIndex(
      (line, index) =>
        index > anchor && cepSenderLine.test(line),
    );
    return lines.slice(anchor, sender < 0 ? lines.length : sender).join("\n");
  }

  const addressAnchor = lines.findIndex((line) =>
    /\bendere[çcg]o\s*:/i.test(line),
  );
  if (addressAnchor >= 0) {
    const start = Math.max(0, addressAnchor - 3);
    const sender = lines.findIndex(
      (line, index) => index > addressAnchor && cepSenderLine.test(line),
    );
    return lines.slice(start, sender < 0 ? lines.length : sender).join("\n");
  }

  const cepSelection = selectCep(text);
  if (cepSelection.lineIndex >= 0 && cepSelection.distinctCount >= 2) {
    // Há mais de um CEP na etiqueta sem cabeçalho "DESTINATÁRIO".
    // Na Amazon, o CEP do CD (remetente) fica acima do CEP de destino.
    const senderCepAbove = lines.findIndex(
      (line, index) =>
        index < cepSelection.lineIndex &&
        Array.from(line.matchAll(cepPattern)).some(
          (m) => formatCep(m[0]) !== cepSelection.value,
        ),
    );
    if (senderCepAbove >= 0) {
      let start = senderCepAbove + 1;
      while (start < lines.length && /^(?:br|brasil|brazil)$/i.test(lines[start])) {
        start += 1;
      }
      return lines.slice(start).join("\n");
    }

    // Na Shopee sem cabeçalho, o CEP do remetente fica abaixo do destino.
    const senderCepBelow = lines.findIndex(
      (line, index) =>
        index > cepSelection.lineIndex &&
        Array.from(line.matchAll(cepPattern)).some(
          (m) => formatCep(m[0]) !== cepSelection.value,
        ),
    );
    if (senderCepBelow >= 0) {
      const cutAt = Math.max(cepSelection.lineIndex + 1, senderCepBelow - 2);
      return lines.slice(0, cutAt).join("\n");
    }
  }

  // Etiqueta com 1 CEP de logística/remetente acima do destinatário (ex.: texto
  // parcial da Amazon em que o CEP de destino ficou cortado).
  if (cepSelection.lineIndex >= 0 && cepSelection.distinctCount === 1) {
    const prevContext = lines
      .slice(Math.max(0, cepSelection.lineIndex - 2), cepSelection.lineIndex + 1)
      .join(" ");
    if (cepLogisticsLine.test(prevContext) && cepSelection.lineIndex + 1 < lines.length) {
      let start = cepSelection.lineIndex + 1;
      while (start < lines.length && /^(?:br|brasil|brazil)$/i.test(lines[start])) {
        start += 1;
      }
      if (start < lines.length) return lines.slice(start).join("\n");
    }
  }

  return text;
}

function cleanSenderCandidate(candidate: string) {
  const cleaned = candidate
    .replace(
      /^.*?(?:remetente|remetent|sender|shipper|ship\s*from|origem|vendedor|emitente|loja)\s*[:-]?\s*/i,
      "",
    )
    .replace(/^\s*(?:raz[aã]o\s+social|nome)\s*[:-]\s*/i, "")
    .replace(/\s+(?:cnpj|cpf|cep|tel|fone)\b.*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length < 3 || cleaned.length > 60) return "";
  if (/^\d[\d\s./-]*$/.test(cleaned)) return "";
  const normalized = normalizeForCheck(cleaned);
  if (leadingStreetAbbreviation.test(normalized)) return "";
  if (
    /\b(?:rua|avenida|alameda|travessa|estrada|rodovia|via|acesso|praca|largo|bairro|cep|apto|apartamento|bloco|complemento|endereco|enderego|volume|danfe|envio|previsto|chave|assinatura|recebedor)\b/.test(
      normalized,
    )
  ) {
    return "";
  }
  if (cityStateLine.test(normalized)) return "";
  if (!/[A-Za-zÀ-ÿ]{2,}/.test(cleaned)) return "";
  return cleaned;
}

/**
 * Extrai o nome da loja/remetente quando há âncora explícita ("REMETENTE",
 * "VENDEDOR", "EMITENTE"). Serve de fallback para o campo Empresa quando a
 * etiqueta não imprime o nome de nenhuma transportadora conhecida.
 */
export function findSenderName(text: string) {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const anchor = lines.findIndex((line) => cepSenderLine.test(line));
  if (anchor < 0) return "";
  for (const candidate of lines.slice(anchor, anchor + 3)) {
    const name = cleanSenderCandidate(candidate);
    if (name) return name;
  }
  return "";
}

export type ParsedLabel = {
  recipient_name: string;
  unit_number: string;
  block_name: string;
  carrier: string;
  sender_name?: string;
  tracking_code: string;
  destination_cep: string;
  destination_street: string;
  destination_number: string;
};

/** Mesmo formato do artefato `label-lab-rules/v1`, sem os campos de endereço. */
export type LabelLabRule = { pattern: string; note?: string };
export type LabelLabDynamicRules = Partial<
  Record<
    "carrier" | "tracking_code" | "unit_number" | "recipient_name",
    LabelLabRule[]
  >
>;

const dynamicRuleInputLimit = 3_000;

function firstRuleValue(
  rules: LabelLabDynamicRules | undefined,
  field: keyof LabelLabDynamicRules,
  text: string,
) {
  for (const rule of (rules?.[field] ?? []).slice(0, 12)) {
    if (
      !rule ||
      typeof rule.pattern !== "string" ||
      rule.pattern.length < 4 ||
      rule.pattern.length > 160
    ) {
      continue;
    }
    try {
      const match = new RegExp(rule.pattern, "i").exec(text);
      if (!match) continue;
      const value = (match[1] ?? match[0]).replace(/\s+/g, " ").trim();
      if (value) return value;
    } catch {
      // Uma regex publicada com erro nunca derruba o recebimento.
    }
  }
  return "";
}

function canonicalCarrier(value: string) {
  const normalized = value.toLocaleLowerCase("pt-BR");
  return (
    carrierValues.find(
      (carrier) =>
        carrier !== "unknown" &&
        carrier.toLocaleLowerCase("pt-BR") === normalized,
    ) ?? value
  );
}

export type ParsedLabelConfidence = {
  recipient_name: boolean;
  destination_cep: boolean;
};

export type ParsedLabelWithMeta = {
  parsed: ParsedLabel;
  confident: ParsedLabelConfidence;
};

function parseBuiltInWithMeta(text: string): ParsedLabelWithMeta {
  const tracking = findTracking(text);
  const destination = destinationText(text);
  const recipient = findRecipientInSection(destination);
  const cep = selectCep(destination, recipient.value);
  return {
    parsed: {
      recipient_name: recipient.value,
      unit_number: findUnit(destination),
      block_name: findBlock(destination),
      carrier: tracking.carrier,
      sender_name: findSenderName(text),
      tracking_code: tracking.code,
      destination_cep: cep.value,
      destination_street: findStreet(destination),
      destination_number: findStreetNumber(destination),
    },
    confident: {
      recipient_name: recipient.confident,
      destination_cep: cep.confident,
    },
  };
}

/**
 * Regras publicadas vencem o parser embutido no campo que casaram. O texto é
 * recortado para limitar o trabalho de expressões escritas à mão; o endereço
 * continua vindo somente das regras fixas e da checagem determinística.
 */
export function parseLabelWithMeta(
  text: string,
  dynamicRules?: LabelLabDynamicRules | null,
): ParsedLabelWithMeta {
  const { parsed, confident } = parseBuiltInWithMeta(text);
  if (!dynamicRules) return { parsed, confident };

  const input = text.slice(0, dynamicRuleInputLimit);
  const carrier = firstRuleValue(dynamicRules, "carrier", input);
  const tracking = firstRuleValue(dynamicRules, "tracking_code", input);
  const unit = firstRuleValue(dynamicRules, "unit_number", input);
  const recipient = firstRuleValue(dynamicRules, "recipient_name", input);

  return {
    parsed: {
      ...parsed,
      ...(carrier ? { carrier: canonicalCarrier(carrier) } : {}),
      ...(tracking
        ? {
            tracking_code: tracking
              .replace(/[\s-]/g, "")
              .toUpperCase()
              .slice(0, 80),
          }
        : {}),
      ...(unit ? { unit_number: unit.toUpperCase().slice(0, 30) } : {}),
      ...(recipient ? { recipient_name: recipient.slice(0, 120) } : {}),
    },
    confident: {
      recipient_name: Boolean(recipient) || confident.recipient_name,
      destination_cep: confident.destination_cep,
    },
  };
}

export function parseLabel(
  text: string,
  dynamicRules?: LabelLabDynamicRules | null,
): ParsedLabel {
  return parseLabelWithMeta(text, dynamicRules).parsed;
}
