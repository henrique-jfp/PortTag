import { describe, expect, it } from "vitest";
import {
  condominiumIdFromInstance,
  constantTimeEquals,
  evolutionErrorMessage,
  extractQrCode,
  instanceNameFor,
  mapConnectionState,
  normalizeEventName,
  normalizePhoneNumber,
} from "./whatsapp.ts";

const CONDOMINIUM_ID = "7128722c-ff2c-43a0-a580-abb1f3e46fbe";
const INSTANCE = "condo_7128722cff2c43a0a580abb1f3e46fbe";

describe("instance naming", () => {
  it("gera o nome padronizado", () => {
    expect(instanceNameFor(CONDOMINIUM_ID)).toBe(INSTANCE);
  });

  it("recupera o condomínio pelo nome da instância", () => {
    expect(condominiumIdFromInstance(INSTANCE)).toBe(CONDOMINIUM_ID);
    expect(condominiumIdFromInstance(INSTANCE.toUpperCase())).toBe(CONDOMINIUM_ID);
  });

  it("ignora instâncias que não pertencem ao padrão", () => {
    expect(condominiumIdFromInstance("diag_qr_test")).toBeNull();
    expect(condominiumIdFromInstance("condo_abc")).toBeNull();
  });
});

describe("extractQrCode", () => {
  it("lê o formato antigo no topo", () => {
    expect(extractQrCode({ base64: "AAA", code: "2@abc", count: 1 })).toEqual({
      base64: "AAA",
      code: "2@abc",
      pairingCode: null,
    });
  });

  it("lê o QR aninhado em data.qrcode", () => {
    expect(
      extractQrCode({
        event: "qrcode.updated",
        data: { qrcode: { base64: "BBB", code: "2@def" } },
      }),
    ).toEqual({ base64: "BBB", code: "2@def", pairingCode: null });
  });

  it("lê pairing code sem imagem", () => {
    expect(extractQrCode({ pairingCode: "WZYEH1YY", count: 1 })).toEqual({
      base64: null,
      code: null,
      pairingCode: "WZYEH1YY",
    });
  });

  it("devolve nulo quando a Evolution não tem QR disponível", () => {
    expect(extractQrCode({ count: 0 })).toBeNull();
    expect(extractQrCode(null)).toBeNull();
    expect(extractQrCode("erro")).toBeNull();
  });
});

describe("eventos e estados", () => {
  it("normaliza nomes de evento da Evolution", () => {
    expect(normalizeEventName("qrcode.updated")).toBe("QRCODE_UPDATED");
    expect(normalizeEventName("connection-update")).toBe("CONNECTION_UPDATE");
    expect(normalizeEventName("QRCODE_UPDATED")).toBe("QRCODE_UPDATED");
  });

  it("mapeia estados de conexão", () => {
    expect(mapConnectionState("open")).toBe("connected");
    expect(mapConnectionState("connecting")).toBe("connecting");
    expect(mapConnectionState("close")).toBe("disconnected");
    expect(mapConnectionState(undefined)).toBe("disconnected");
  });

  it("normaliza o número do chip com e sem DDI", () => {
    expect(normalizePhoneNumber("(21) 99999-8888")).toBe("5521999998888");
    expect(normalizePhoneNumber("5521999998888")).toBe("5521999998888");
    expect(normalizePhoneNumber("+55 21 99999-8888")).toBe("5521999998888");
  });

  it("rejeita números incompletos ou com DDI estrangeiro", () => {
    expect(normalizePhoneNumber("9999-8888")).toBeNull();
    expect(normalizePhoneNumber("+1 212 555 0100")).toBeNull();
    expect(normalizePhoneNumber(undefined)).toBeNull();
  });
});

describe("mensagens de erro", () => {
  it("extrai o texto real da Evolution", () => {
    expect(
      evolutionErrorMessage(
        { response: { message: ["A instância não existe"] } },
        "Erro genérico",
      ),
    ).toBe("A instância não existe");
  });

  it("usa o fallback quando não há mensagem", () => {
    expect(evolutionErrorMessage({ count: 0 }, "Erro genérico")).toBe(
      "Erro genérico",
    );
  });

  it("compara segredos em tempo constante", () => {
    expect(constantTimeEquals("segredo", "segredo")).toBe(true);
    expect(constantTimeEquals("segredo", "SEGREDO")).toBe(false);
    expect(constantTimeEquals("abc", "abcd")).toBe(false);
  });
});
