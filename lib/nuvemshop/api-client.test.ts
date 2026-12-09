// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { NuvemshopApiClient, NuvemshopApiError } from "./api-client";
import { nuvemshopApiBase } from "./config";

function resposta(status: number, body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const cliente = () => new NuvemshopApiClient({ storeId: "123", accessToken: "tok" });

describe("nuvemshopApiBase", () => {
  it("usa o host real sem variável", () => {
    vi.stubEnv("NUVEMSHOP_API_BASE_URL", "");
    expect(nuvemshopApiBase()).toBe("https://api.tiendanube.com/v1");
  });
  it("aceita receptor local e apara a barra", () => {
    vi.stubEnv("NUVEMSHOP_API_BASE_URL", "http://127.0.0.1:3994/v1/");
    expect(nuvemshopApiBase()).toBe("http://127.0.0.1:3994/v1");
  });
  it("recusa esquema estranho e cai no host real", () => {
    vi.stubEnv("NUVEMSHOP_API_BASE_URL", "file:///etc/passwd");
    expect(nuvemshopApiBase()).toBe("https://api.tiendanube.com/v1");
  });
});

describe("listOrders", () => {
  it("monta a consulta com janela, página, status=any e o cabeçalho Authentication", async () => {
    const fetchMock = vi.fn().mockResolvedValue(resposta(200, "[]"));
    vi.stubGlobal("fetch", fetchMock);
    await cliente().listOrders({
      updatedAtMin: "2026-01-01T00:00:00.000Z",
      updatedAtMax: "2026-02-01T00:00:00.000Z",
      page: 3,
      perPage: 50,
    });
    const [url, init] = fetchMock.mock.calls[0]!;
    const u = new URL(String(url));
    expect(u.pathname).toBe("/v1/123/orders");
    expect(u.searchParams.get("updated_at_min")).toBe("2026-01-01T00:00:00.000Z");
    expect(u.searchParams.get("updated_at_max")).toBe("2026-02-01T00:00:00.000Z");
    expect(u.searchParams.get("page")).toBe("3");
    expect(u.searchParams.get("per_page")).toBe("50");
    expect(u.searchParams.get("status")).toBe("any");
    expect((init as RequestInit).headers).toMatchObject({ Authentication: "bearer tok" });
  });

  it("404 'Last page is 0' (janela vazia) vira lista vazia", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      resposta(404, '{"code":404,"message":"Not Found","description":"Last page is 0"}'),
    ));
    await expect(cliente().listOrders({ updatedAtMin: "a", updatedAtMax: "b", page: 1, perPage: 50 })).resolves.toEqual([]);
  });

  it("429 carrega retryAfterMs de x-rate-limit-reset", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(resposta(429, "{}", { "x-rate-limit-reset": "1500" })));
    const err = await cliente()
      .listOrders({ updatedAtMin: "a", updatedAtMax: "b", page: 1, perPage: 50 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NuvemshopApiError);
    expect((err as NuvemshopApiError).status).toBe(429);
    expect((err as NuvemshopApiError).retryAfterMs).toBe(1500);
  });

  it("429 sem cabeçalho deixa retryAfterMs null", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(resposta(429, "{}")));
    const err = (await cliente()
      .listOrders({ updatedAtMin: "a", updatedAtMax: "b", page: 1, perPage: 50 })
      .catch((e: unknown) => e)) as NuvemshopApiError;
    expect(err.retryAfterMs).toBeNull();
  });
});

describe("getOrder", () => {
  it("404 lança not_found (pedido apagado)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(resposta(404, '{"code":404}')));
    const err = (await cliente().getOrder("55").catch((e: unknown) => e)) as NuvemshopApiError;
    expect(err.status).toBe(404);
    expect(err.code).toBe("not_found");
  });
  it("devolve o JSON do pedido", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(resposta(200, '{"id":55}')));
    await expect(cliente().getOrder("55")).resolves.toEqual({ id: 55 });
  });
});

describe("erro sem corpo nunca vira sucesso", () => {
  const janela = { updatedAtMin: "a", updatedAtMax: "b", page: 1, perPage: 50 };

  it("429 sem corpo em listOrders lança com retryAfterMs do cabeçalho", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(resposta(429, "", { "x-rate-limit-reset": "1500" })));
    const err = (await cliente().listOrders(janela).catch((e: unknown) => e)) as NuvemshopApiError;
    expect(err).toBeInstanceOf(NuvemshopApiError);
    expect(err.status).toBe(429);
    expect(err.retryAfterMs).toBe(1500);
  });

  it("502 sem corpo em listOrders lança e não devolve lista vazia", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(resposta(502, "")));
    const err = (await cliente().listOrders(janela).catch((e: unknown) => e)) as NuvemshopApiError;
    expect(err).toBeInstanceOf(NuvemshopApiError);
    expect(err.status).toBe(502);
  });

  it("404 sem corpo em getOrder lança not_found", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(resposta(404, "")));
    const err = (await cliente().getOrder("55").catch((e: unknown) => e)) as NuvemshopApiError;
    expect(err).toBeInstanceOf(NuvemshopApiError);
    expect(err.code).toBe("not_found");
  });

  it("404 sem corpo em listOrders continua lista vazia", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(resposta(404, "")));
    await expect(cliente().listOrders(janela)).resolves.toEqual([]);
  });

  it("200 sem corpo continua sucesso (undefined)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 204 })));
    await expect(cliente().getOrder("55")).resolves.toBeUndefined();
  });

  it("timeout na leitura do corpo vira NuvemshopApiError, não DOMException", async () => {
    const corpoQueExpira = {
      status: 200,
      ok: true,
      headers: new Headers(),
      text: () => Promise.reject(new DOMException("The operation timed out.", "TimeoutError")),
    } as unknown as Response;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(corpoQueExpira));
    const err = await cliente().getOrder("55").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NuvemshopApiError);
    expect(err).not.toBeInstanceOf(DOMException);
    expect((err as NuvemshopApiError).code).toBe("network_error");
  });
});

describe("listProducts", () => {
  it("monta a consulta com página, tamanho e, quando há cursor, updated_at_min", async () => {
    const fetchMock = vi.fn().mockResolvedValue(resposta(200, "[]"));
    vi.stubGlobal("fetch", fetchMock);
    await cliente().listProducts({ page: 2, perPage: 200, updatedAtMin: "2026-10-01T00:00:00.000Z" });
    const u = new URL(String(fetchMock.mock.calls[0]![0]));
    expect(u.pathname).toBe("/v1/123/products");
    expect(u.searchParams.get("page")).toBe("2");
    expect(u.searchParams.get("per_page")).toBe("200");
    expect(u.searchParams.get("updated_at_min")).toBe("2026-10-01T00:00:00.000Z");
  });

  it("sem cursor não manda updated_at_min (carga inteira)", async () => {
    const fetchMock = vi.fn().mockResolvedValue(resposta(200, "[]"));
    vi.stubGlobal("fetch", fetchMock);
    await cliente().listProducts({ page: 1, perPage: 200 });
    expect(new URL(String(fetchMock.mock.calls[0]![0])).searchParams.has("updated_at_min")).toBe(false);
  });

  it("404 'Last page is 0' (loja sem produto) vira lista vazia", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(resposta(404, '{"code":404,"description":"Last page is 0"}')));
    await expect(cliente().listProducts({ page: 1, perPage: 200 })).resolves.toEqual([]);
  });

  it("429 continua sendo erro, para o dreno reagendar", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(resposta(429, "{}", { "x-rate-limit-reset": "900" })));
    const err = (await cliente().listProducts({ page: 1, perPage: 200 }).catch((e: unknown) => e)) as NuvemshopApiError;
    expect(err).toBeInstanceOf(NuvemshopApiError);
    expect(err.retryAfterMs).toBe(900);
  });
});

describe("getProduct", () => {
  it("busca /products/{id} com o id escapado", async () => {
    const fetchMock = vi.fn().mockResolvedValue(resposta(200, '{"id":77}'));
    vi.stubGlobal("fetch", fetchMock);
    await expect(cliente().getProduct("77/../x")).resolves.toEqual({ id: 77 });
    expect(new URL(String(fetchMock.mock.calls[0]![0])).pathname).toBe("/v1/123/products/77%2F..%2Fx");
  });
});

describe("corpo vazio (casos da upstream)", () => {
  it("mantém a exclusão de webhook sem corpo de resposta como sucesso", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 204 })));

    await expect(cliente().deleteWebhook(42)).resolves.toBeUndefined();
  });

  it("preserva o status e a classificação de uma resposta de erro vazia", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 429 })));

    await expect(cliente().getStore()).rejects.toMatchObject({
      name: "NuvemshopApiError",
      status: 429,
      code: "rate_limited",
      body: "",
    });
  });
});
