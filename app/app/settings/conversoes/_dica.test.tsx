import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { DicaDeAjuda } from "./_dica";
import { SecaoDeConversoes, SubgrupoDeConversoes } from "./_secaoDeConversoes";

afterEach(cleanup);

describe("DicaDeAjuda", () => {
  it("abre um diálogo com nome acessível igual ao rótulo do botão", () => {
    render(
      <DicaDeAjuda rotulo="Más detalles">
        <p>Texto longo da ayuda</p>
      </DicaDeAjuda>,
    );
    const botao = screen.getByRole("button", { name: "Más detalles" });
    expect(botao.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(botao);
    expect(screen.getByRole("dialog", { name: "Más detalles" })).toBeTruthy();
    expect(screen.getByText("Texto longo da ayuda")).toBeTruthy();
  });

  it("limita a altura do balão ao espaço disponível e rola por dentro", () => {
    render(
      <DicaDeAjuda rotulo="Mais detalhes">
        <p>Texto</p>
      </DicaDeAjuda>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Mais detalhes" }));
    const balao = screen.getByRole("dialog", { name: "Mais detalhes" });
    expect(balao.className).toContain("max-h-(--radix-popover-content-available-height)");
    expect(balao.className).toContain("overflow-y-auto");
  });
});

describe("molduras da tela de Conversões", () => {
  it("a seção usa o rótulo da dica que a página passou, sem texto fixo em português", () => {
    render(
      <SecaoDeConversoes
        id="pendencias"
        titulo="Conversiones no reportadas"
        descricao="Ventas que la plataforma no aceptó."
        dica={<p>Detalle</p>}
        rotuloDaDica="Más detalles"
      >
        <div />
      </SecaoDeConversoes>,
    );
    expect(screen.getByRole("button", { name: "Más detalles" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Mais detalhes" })).toBeNull();
  });

  it("o subgrupo usa o rótulo da dica que a página passou", () => {
    render(
      <SubgrupoDeConversoes titulo="Alternativa" dica={<p>Detalle</p>} rotuloDaDica="Más detalles">
        <div />
      </SubgrupoDeConversoes>,
    );
    expect(screen.getByRole("button", { name: "Más detalles" })).toBeTruthy();
  });
});
