import { describe, expect, it } from "vitest";

import { applyFilters, filtersFromParams, filtersToParams, type LeadFilters } from "./filters";
import { filtrosDaLista, lerFiltrosDaLista, paramsDosFiltrosDaLista } from "./filtros-da-lista";
import type { Lead } from "@/lib/types/leads";

const comercial = { id: "venda", title: "Venda", status: "open", tags: [], nao_comercial_em: null } as unknown as Lead;
const suporte = { ...comercial, id: "suporte", nao_comercial_em: "2026-12-01T10:00:00Z" };

describe("não comerciais nas visões de vendas", () => {
  it("retira o atendimento do quadro e calendário por padrão sem alterar o cache original", () => {
    const cache = [comercial, suporte];
    expect(applyFilters(cache, {}).map((l) => l.id)).toEqual(["venda"]);
    expect(cache).toHaveLength(2);
  });

  it("a consulta explícita inclui não comerciais e preserva os demais filtros na URL", () => {
    const filtros = { mostrarNaoComerciais: true, owner: "ana", status: "open" } as LeadFilters;
    const qs = filtersToParams(filtros);
    expect(new URLSearchParams(qs).get("nao_comerciais")).toBe("1");
    expect(filtersFromParams(new URLSearchParams(qs))).toMatchObject(filtros);
    expect(applyFilters([comercial, suporte], { mostrarNaoComerciais: true } as LeadFilters)).toHaveLength(2);
  });

  it("leva o recorte para a consulta paginada e distingue sua chave de cache", () => {
    const filtro = filtrosDaLista({ mostrarNaoComerciais: true } as LeadFilters);
    expect(filtro).toEqual({ mostrarNaoComerciais: true });
    expect(paramsDosFiltrosDaLista(filtro)).toBe("nao_comerciais=1");
    expect(lerFiltrosDaLista(new URLSearchParams("nao_comerciais=1"))).toEqual({ ok: true, filtros: filtro });
    expect(lerFiltrosDaLista(new URLSearchParams("nao_comerciais=sim"))).toEqual({ ok: false, campo: "nao_comerciais" });
  });
});
