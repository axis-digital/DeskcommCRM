import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Dica } from "./dica";

function simularPonteiro(grosso: boolean) {
  vi.stubGlobal("matchMedia", (consulta: string) => ({
    // Só `any-pointer` responde: simula o notebook com tela sensível, cujo
    // ponteiro primário (`pointer`) é o mouse, mas que também aceita toque.
    matches: grosso && consulta === "(any-pointer: coarse)",
    media: consulta,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("<Dica>", () => {
  it("renderiza um botão com o rótulo como nome acessível", () => {
    simularPonteiro(false);
    render(<Dica rotulo="Sobre o modo de teste">Texto da dica</Dica>);
    const botao = screen.getByRole("button", { name: "Sobre o modo de teste" });
    expect(botao).toHaveAttribute("aria-label", "Sobre o modo de teste");
    expect(botao).toHaveAttribute("type", "button");
    // Fechada: o conteúdo não está na tela.
    expect(screen.queryByText("Texto da dica")).not.toBeInTheDocument();
  });

  it("abre no foco do teclado (ponteiro fino)", async () => {
    simularPonteiro(false);
    const user = userEvent.setup();
    render(<Dica rotulo="Ajuda">Conteúdo da ajuda</Dica>);
    await user.tab();
    expect(screen.getByRole("button", { name: "Ajuda" })).toHaveFocus();
    expect((await screen.findAllByText("Conteúdo da ajuda")).length).toBeGreaterThan(0);
  });

  it("abre no hover (ponteiro fino)", async () => {
    simularPonteiro(false);
    const user = userEvent.setup();
    render(<Dica rotulo="Ajuda">Conteúdo no hover</Dica>);
    await user.hover(screen.getByRole("button", { name: "Ajuda" }));
    expect((await screen.findAllByText("Conteúdo no hover")).length).toBeGreaterThan(0);
  });

  it("abre no toque como Popover (ponteiro grosso)", async () => {
    simularPonteiro(true);
    const user = userEvent.setup();
    render(<Dica rotulo="Ajuda">Conteúdo no toque</Dica>);
    await user.click(screen.getByRole("button", { name: "Ajuda" }));
    const conteudo = await screen.findByText("Conteúdo no toque");
    // Superfície neutra, não o laranja do TooltipContent.
    expect(conteudo.closest("[role='dialog']")?.className).toContain("bg-popover");
    expect(conteudo.closest("[role='dialog']")?.className).not.toContain("bg-primary");
  });

  it("a superfície do tooltip é neutra e quebra palavras longas", async () => {
    simularPonteiro(false);
    const user = userEvent.setup();
    render(<Dica rotulo="Ajuda">https://exemplo.com/um/caminho/muito/longo</Dica>);
    await user.tab();
    const [conteudo] = await screen.findAllByText("https://exemplo.com/um/caminho/muito/longo");
    const caixa = conteudo?.closest("[data-side]");
    if (!(caixa instanceof HTMLElement)) throw new Error("balão do tooltip não encontrado");
    expect(caixa.className).toContain("bg-popover");
    expect(caixa.className).not.toContain("bg-primary");
    expect(caixa.className).toContain("max-w-xs");
    expect(caixa.className).toContain("break-words");
  });
});
