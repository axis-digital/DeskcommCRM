import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { GrupoRecolhivel } from "./_grupoRecolhivel";

afterEach(() => {
  cleanup();
  window.location.hash = "";
});

function Grupo() {
  return (
    <GrupoRecolhivel id="regras-teste" titulo="Regras por etapa" resumo="2 regras ativas">
      <input aria-label="Nome da regra" defaultValue="" />
    </GrupoRecolhivel>
  );
}

describe("GrupoRecolhivel", () => {
  it("começa fechado e mostra o resumo no cabeçalho", () => {
    render(<Grupo />);
    const botao = screen.getByRole("button", { name: /Regras por etapa/ });
    expect(botao.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText("2 regras ativas")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Regras por etapa" })).toBeNull();
  });

  it("abre e fecha pelo botão", () => {
    render(<Grupo />);
    const botao = screen.getByRole("button", { name: /Regras por etapa/ });
    fireEvent.click(botao);
    expect(botao.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("region", { name: "Regras por etapa" })).toBeTruthy();
    fireEvent.click(botao);
    expect(botao.getAttribute("aria-expanded")).toBe("false");
  });

  it("fechar não apaga o que foi digitado: o painel continua montado", () => {
    render(<Grupo />);
    const botao = screen.getByRole("button", { name: /Regras por etapa/ });
    fireEvent.click(botao);
    fireEvent.change(screen.getByLabelText("Nome da regra"), { target: { value: "Venda" } });
    fireEvent.click(botao);
    fireEvent.click(botao);
    expect((screen.getByLabelText("Nome da regra") as HTMLInputElement).value).toBe("Venda");
  });

  it("abre sozinho quando a URL aponta para o id do grupo", () => {
    window.location.hash = "#regras-teste";
    render(<Grupo />);
    expect(
      screen.getByRole("button", { name: /Regras por etapa/ }).getAttribute("aria-expanded"),
    ).toBe("true");
  });
});
