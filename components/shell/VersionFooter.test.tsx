import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup } from "@testing-library/react";

const state = vi.hoisted(() => ({ data: { current_version: "1.2.0", latest_version: "v1.3.0", is_owner: true, update_available: true } }));
vi.mock("@/hooks/system/useSystemVersion", () => ({ useSystemVersion: () => state }));
vi.mock("@/hooks/i18n/useT", () => ({ useT: () => (value: string) => value }));
import { VersionFooter } from "./VersionFooter";

afterEach(() => { cleanup(); state.data.update_available = true; });
describe("installed version remains visible beside the update notice", () => {
  it("shows the reported installed version and the newer release separately", () => {
    render(<VersionFooter collapsed={false} />);
    expect(screen.getByText(/1\.2\.0/)).toBeTruthy();
    expect(screen.getByRole("link", { name: /1\.3\.0/ })).toBeTruthy();
  });

  it("still shows the installed version when no update is offered", () => {
    state.data.update_available = false;
    render(<VersionFooter collapsed={false} />);
    expect(screen.getByText(/1\.2\.0/)).toBeTruthy();
  });

  // Fork Axis: o rodapé mostra só "Versão X.Y.Z" mesmo numa instalação
  // personalizada (decisão do dono, 07/12/2026). A tela de Atualização
  // continua dizendo "Personalizada"; ver docs/axis-fork.md.
  it("shows only the version in a customized installation, without the customized suffix", () => {
    state.data.update_available = false;
    const comIdentidade = state.data as typeof state.data & { identity?: unknown };
    comIdentidade.identity = { status: "confirmed", customized: true };
    try {
      render(<VersionFooter collapsed={false} />);
      expect(screen.getByText("Versão 1.2.0")).toBeTruthy();
      expect(screen.queryByText(/Personalizada/)).toBeNull();
    } finally {
      delete comIdentidade.identity;
    }
  });
});
