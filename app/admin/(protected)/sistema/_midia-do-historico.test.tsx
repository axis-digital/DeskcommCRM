import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const atualizar = vi.hoisted(() => vi.fn());
vi.mock("@/app/actions/settings/updateMidiaDoHistorico", () => ({
  updateMidiaDoHistorico: atualizar,
}));

import { FormularioDaMidiaDoHistorico } from "./_midia-do-historico";

beforeEach(() => {
  atualizar.mockReset();
});

describe("FormularioDaMidiaDoHistorico", () => {
  it("mostra o interruptor ligado e a métrica do dia (baixadas hoje / teto)", () => {
    render(
      <FormularioDaMidiaDoHistorico inicial={{ ligada: true, baixadasHoje: 1234, teto: 5000 }} />,
    );
    expect(
      screen.getByRole("switch", { name: "Baixar áudios e imagens do histórico" }),
    ).toBeChecked();
    expect(screen.getByTestId("midia-do-historico-metrica")).toHaveTextContent(
      "Hoje: 1234 de 5000 downloads do teto diário.",
    );
  });

  it("sem teto diário diz isso; leitura que falhou aparece como `?`, nunca como zero", () => {
    render(
      <FormularioDaMidiaDoHistorico inicial={{ ligada: true, baixadasHoje: null, teto: 0 }} />,
    );
    expect(screen.getByTestId("midia-do-historico-metrica")).toHaveTextContent(
      "Hoje: ? downloads (sem teto diário).",
    );
  });

  it("desligar chama a ação com ligada=false e fica desligado", async () => {
    atualizar.mockResolvedValue({ ok: true });
    render(
      <FormularioDaMidiaDoHistorico inicial={{ ligada: true, baixadasHoje: 0, teto: 5000 }} />,
    );

    await userEvent.setup().click(screen.getByRole("switch"));

    await waitFor(() => expect(atualizar).toHaveBeenCalledWith({ ligada: false }));
    expect(screen.getByRole("switch")).not.toBeChecked();
  });

  it("se a gravação falha, o interruptor VOLTA ao estado real e avisa (não fica 'desligado' com o cron baixando)", async () => {
    atualizar.mockResolvedValue({ ok: false, error: "write_failed" });
    render(
      <FormularioDaMidiaDoHistorico inicial={{ ligada: true, baixadasHoje: 0, teto: 5000 }} />,
    );

    await userEvent.setup().click(screen.getByRole("switch"));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Não deu para salvar. Tente de novo em instantes.",
    );
    expect(screen.getByRole("switch")).toBeChecked();
  });
});
