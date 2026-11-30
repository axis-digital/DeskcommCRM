/**
 * O ECO DO PRÓPRIO ENVIO NÃO VIRA UM SEGUNDO BALÃO "CELULAR" NO FIO.
 *
 * O defeito: quem manda pelo CRM vê duas bolhas por um instante — a do CRM
 * ("você") e uma cópia rotulada "Celular" — e só depois de uma recarga rápida o
 * fio fica com uma. A cópia é o eco que o WhatsApp devolve por webhook
 * (`fromMe`): ele chega ANTES de o envio carimbar o `external_id` na linha do
 * CRM, então a ingestão não tem como ligar as duas e grava o eco como
 * `external_device` (de propósito: perder mensagem do celular é pior que
 * duplicar — #108). O handler de envio apaga o eco quando o canal responde, mas
 * até lá o Realtime já o pôs na tela.
 *
 * A regra daqui é de TELA, não de dado: enquanto um envio nosso do mesmo tipo e
 * do mesmo texto ainda está em voo, uma saída `external_device` igual é tratada
 * como o eco dele e não é desenhada. Nada é apagado — se o envio terminar e a
 * linha do celular continuar existindo (era uma mensagem de verdade, digitada no
 * aparelho), ela aparece no mesmo instante.
 */
import { describe, expect, it } from "vitest";

import type { Message } from "@/lib/types/messaging";
import { semEcoDoProprioEnvio } from "./eco-do-proprio-envio";

const AGORA = Date.parse("2026-11-30T15:00:00.000Z");
const iso = (deslocamentoMs: number) => new Date(AGORA + deslocamentoMs).toISOString();

function msg(over: Partial<Message> & { id: string }): Message {
  return {
    organization_id: "o1",
    conversation_id: "c1",
    channel_session_id: "s1",
    contact_id: "k1",
    external_id: null,
    type: "text",
    direction: "outbound",
    status: "sent",
    ack: null,
    error_code: null,
    error_message: null,
    body: "Olá, tudo bem?",
    media_url: null,
    media_mime: null,
    media_size_bytes: null,
    media_storage_path: null,
    sent_via: "user",
    sent_by_user_id: "u1",
    sent_on_behalf_of_user_id: null,
    sent_at: iso(0),
    delivered_at: null,
    read_at: null,
    metadata: {},
    edited_at: null,
    revoked_at: null,
    reply_to_message_id: null,
    created_at: iso(0),
    updated_at: iso(0),
    ...over,
  } as Message;
}

const otimista = (over: Partial<Message> = {}) =>
  msg({ id: "temp-1", status: "queued", metadata: { _optimistic: true }, ...over });
const envioEmFila = (over: Partial<Message> = {}) =>
  msg({ id: "m-crm", status: "queued", external_id: null, ...over });
const eco = (over: Partial<Message> = {}) =>
  msg({
    id: "m-eco",
    sent_via: "external_device",
    sent_by_user_id: null,
    status: "sent",
    external_id: "3EB0AAAA",
    created_at: iso(1_500),
    sent_at: iso(1_500),
    ...over,
  });

const ids = (l: Message[]) => l.map((m) => m.id);

describe("semEcoDoProprioEnvio", () => {
  it("esconde o eco enquanto o balão otimista do mesmo texto ainda está no fio", () => {
    const fio = [otimista(), eco()];
    expect(ids(semEcoDoProprioEnvio(fio))).toEqual(["temp-1"]);
  });

  it("esconde o eco enquanto a linha do CRM está na fila, sem external_id", () => {
    const fio = [envioEmFila(), eco()];
    expect(ids(semEcoDoProprioEnvio(fio))).toEqual(["m-crm"]);
  });

  it("esconde o eco enquanto a linha do CRM está em `sending`", () => {
    const fio = [envioEmFila({ status: "sending" }), eco()];
    expect(ids(semEcoDoProprioEnvio(fio))).toEqual(["m-crm"]);
  });

  it("vale também para o envio da IA e o da automação", () => {
    for (const sent_via of ["ai", "automation", "system", "crm"] as const) {
      const fio = [envioEmFila({ sent_via }), eco()];
      expect(ids(semEcoDoProprioEnvio(fio)), sent_via).toEqual(["m-crm"]);
    }
  });

  it("o texto é comparado sem espaço nas pontas", () => {
    const fio = [otimista({ body: "  Olá, tudo bem?\n" }), eco()];
    expect(ids(semEcoDoProprioEnvio(fio))).toEqual(["temp-1"]);
  });

  it("esconde o eco que volta COM a linha de assinatura (`*Nome*\\ntexto`) — a linha do CRM guarda só o texto", () => {
    const fio = [otimista(), eco({ body: "*Davi*\nOlá, tudo bem?" })];
    expect(ids(semEcoDoProprioEnvio(fio))).toEqual(["temp-1"]);
  });

  it("a assinatura não faz textos diferentes parecerem iguais", () => {
    const fio = [otimista(), eco({ body: "*Davi*\noutra coisa" })];
    expect(ids(semEcoDoProprioEnvio(fio))).toEqual(["temp-1", "m-eco"]);
  });

  it("mostra a linha do celular quando o envio do CRM já terminou (id carimbado e `sent`)", () => {
    const fio = [envioEmFila({ status: "sent", external_id: "3EB0BBBB" }), eco()];
    expect(ids(semEcoDoProprioEnvio(fio))).toEqual(["m-crm", "m-eco"]);
  });

  it("mostra a mensagem do celular com texto diferente, mesmo com um envio em voo", () => {
    const fio = [otimista(), eco({ body: "outra coisa, digitada no aparelho" })];
    expect(ids(semEcoDoProprioEnvio(fio))).toEqual(["temp-1", "m-eco"]);
  });

  it("mostra a mensagem do celular quando não há envio nosso em voo", () => {
    const fio = [eco()];
    expect(ids(semEcoDoProprioEnvio(fio))).toEqual(["m-eco"]);
  });

  it("não compara tipos diferentes (texto em voo, imagem do celular)", () => {
    const fio = [otimista(), eco({ type: "image", body: "Olá, tudo bem?" })];
    expect(ids(semEcoDoProprioEnvio(fio))).toEqual(["temp-1", "m-eco"]);
  });

  it("uma fila velha, parada há muito, não esconde mensagem do celular", () => {
    const fio = [envioEmFila({ created_at: iso(-3 * 60 * 60_000) }), eco()];
    expect(ids(semEcoDoProprioEnvio(fio))).toEqual(["m-crm", "m-eco"]);
  });

  it("um envio que falhou não esconde nada", () => {
    const fio = [envioEmFila({ status: "failed" }), eco()];
    expect(ids(semEcoDoProprioEnvio(fio))).toEqual(["m-crm", "m-eco"]);
  });

  it("só esconde `external_device` de SAÍDA: a entrada com o mesmo texto fica", () => {
    const fio = [otimista(), eco({ id: "m-in", direction: "inbound", sent_via: "user" })];
    expect(ids(semEcoDoProprioEnvio(fio))).toEqual(["temp-1", "m-in"]);
  });

  it("esconde um eco por envio em voo: dois envios iguais seguidos, um eco só", () => {
    const fio = [otimista(), eco()];
    const doisEcos = [otimista(), eco({ id: "m-eco-2", external_id: "3EB0CCCC" }), eco()];
    expect(ids(semEcoDoProprioEnvio(fio))).toEqual(["temp-1"]);
    // Um envio em voo explica UM eco; o segundo é mensagem de verdade.
    expect(ids(semEcoDoProprioEnvio(doisEcos))).toEqual(["temp-1", "m-eco"]);
  });

  it("devolve a MESMA lista quando nada é escondido (o useMemo do fio não recalcula à toa)", () => {
    const fio = [msg({ id: "a" }), msg({ id: "b", direction: "inbound" })];
    expect(semEcoDoProprioEnvio(fio)).toBe(fio);
  });

  it("não altera a lista de entrada", () => {
    const fio = [otimista(), eco()];
    const copia = [...fio];
    semEcoDoProprioEnvio(fio);
    expect(fio).toEqual(copia);
  });
});
