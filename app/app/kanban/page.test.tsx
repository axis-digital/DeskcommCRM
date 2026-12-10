/**
 * A aba "Funis" abre o QUADRO, não a lista (decisão do dono do fork, 2026-10-15).
 *
 * A upstream (#5769) só desvia para o quadro quando há UM funil vivo e, com
 * vários, mostra a lista. O fork vai além: `/app/kanban` nunca renderiza a
 * lista — abre o quadro do funil padrão (ou do primeiro vivo, pela ordem da
 * organização), e a lista mora em `/app/kanban/funis`.
 *
 * Este arquivo mantém os casos da upstream que ainda valem (um funil, nenhum
 * funil, arquivado não conta, padrão vence) com o resultado do fork, e a ponte
 * `?lista=1`: é o endereço da lista na upstream (links, atalhos e specs dela),
 * e aqui leva à lista do fork mesmo com um funil só. O redirecionador em si
 * (deep link `?lead=`, filtro por organização) tem o teste dele em `page.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { requireAuthMock, resolveActiveOrgMock, createClientMock, redirectMock } = vi.hoisted(
  () => ({
    requireAuthMock: vi.fn(),
    resolveActiveOrgMock: vi.fn(),
    createClientMock: vi.fn(),
    redirectMock: vi.fn(),
  }),
);

vi.mock("@/lib/auth/server", () => ({
  requireAuth: requireAuthMock,
  resolveActiveOrg: resolveActiveOrgMock,
}));

vi.mock("@/lib/supabase/server", () => ({ createClient: createClientMock }));

vi.mock("next/navigation", () => ({ redirect: redirectMock }));

import FunilDaAbaPage from "./page";

const ORG = "11111111-1111-4111-8111-111111111111";

interface FunilDaConsulta {
  id: string;
  name: string;
  position: number;
  is_default: boolean;
  is_archived: boolean;
}

function funil(id: string, extra: Partial<FunilDaConsulta> = {}): FunilDaConsulta {
  return {
    id,
    name: `Funil ${id}`,
    position: 0,
    is_default: false,
    is_archived: false,
    ...extra,
  };
}

/** A consulta da página (`from → select → eq`) devolvendo estas linhas. */
function bancoComFunil(funis: FunilDaConsulta[]): void {
  const eq = vi.fn().mockResolvedValue({ data: funis, error: null });
  const select = vi.fn(() => ({ eq }));
  createClientMock.mockResolvedValue({ from: vi.fn(() => ({ select })) });
}

/** Abre a rota e devolve o destino do redirecionamento (o dublê lança, como o Next). */
async function destinoDe(params: Record<string, string> = {}): Promise<string> {
  try {
    await FunilDaAbaPage({ searchParams: Promise.resolve(params) });
  } catch (e) {
    const m = /^REDIRECT:(.*)$/.exec(e instanceof Error ? e.message : "");
    if (m) return m[1] as string;
    throw e;
  }
  throw new Error("a rota não redirecionou: no fork ela nunca renderiza a lista");
}

beforeEach(() => {
  redirectMock.mockReset();
  // `redirect()` do Next interrompe a renderização lançando: o dublê faz o mesmo.
  redirectMock.mockImplementation((destino: string) => {
    throw new Error(`REDIRECT:${destino}`);
  });
  createClientMock.mockReset();
  requireAuthMock.mockResolvedValue({ id: "u-1", idioma: "pt-BR", is_platform_admin: false });
  resolveActiveOrgMock.mockResolvedValue({ orgId: ORG, role: "admin" });
});

describe("/app/kanban — a aba Funis abre o quadro (fork; base: #5769)", () => {
  it("com um funil vivo, manda para o quadro dele", async () => {
    bancoComFunil([funil("p-1")]);

    expect(await destinoDe()).toBe("/app/pipelines/p-1");
    expect(redirectMock).toHaveBeenCalledTimes(1);
  });

  it("sem funil nenhum, vai para a lista, que ensina a criar o primeiro", async () => {
    bancoComFunil([]);

    expect(await destinoDe()).toBe("/app/kanban/funis");
  });

  it("com dois funis, abre o quadro do primeiro vivo — não a lista (a upstream mostraria a lista)", async () => {
    bancoComFunil([funil("p-2", { position: 1 }), funil("p-1")]);

    expect(await destinoDe()).toBe("/app/pipelines/p-1");
  });

  it("com dois funis e um deles padrão, abre o padrão", async () => {
    bancoComFunil([funil("p-1"), funil("p-2", { position: 1, is_default: true })]);

    expect(await destinoDe()).toBe("/app/pipelines/p-2");
  });

  it("funil arquivado não conta: um vivo e um arquivado abrem o vivo", async () => {
    bancoComFunil([funil("p-1", { is_archived: true }), funil("p-2", { position: 1 })]);

    expect(await destinoDe()).toBe("/app/pipelines/p-2");
  });

  it("só com funis arquivados, vai para a lista", async () => {
    bancoComFunil([funil("p-1", { is_archived: true })]);

    expect(await destinoDe()).toBe("/app/kanban/funis");
  });

  it("`?lista=1` leva à lista do fork mesmo com um funil só — a porta de quem administra", async () => {
    bancoComFunil([funil("p-1")]);

    expect(await destinoDe({ lista: "1" })).toBe("/app/kanban/funis");
    // A ponte decide antes de consultar o banco: nada a ler para ir à lista.
    expect(createClientMock).not.toHaveBeenCalled();
  });

  it("`?lista=` com outro valor não é a ponte: segue para o quadro", async () => {
    bancoComFunil([funil("p-1")]);

    expect(await destinoDe({ lista: "0" })).toBe("/app/pipelines/p-1");
  });
});
