"use client";

import { useEffect, useState, type ReactNode } from "react";

import { CaretDown } from "@/lib/ui/icons";

import { DicaDeAjuda } from "./_dica";
import type { ComDica } from "./_secaoDeConversoes";

/**
 * Um subgrupo da tela de Conversões que começa FECHADO e mostra um resumo no cabeçalho.
 *
 * ─── Por que não o `Accordion` de `components/ui` ──────────────────────────────
 *
 * Aquele desmonta o painel quando fecha ("o painel só existe no DOM quando aberto").
 * Aqui o painel guarda FORMULÁRIO: as regras por etapa e os endereços de captura mantêm
 * rascunho em estado. Fechar o grupo não pode apagar o que a pessoa acabou de digitar,
 * então o painel continua montado e só ganha `hidden` (some da tela, do tab e do leitor
 * de tela, mas conserva o estado).
 *
 * O resumo existe para o estado não ficar escondido junto com o conteúdo: fechado, o
 * cabeçalho ainda diz "3 regras ativas" ou "Ligado · +55…". O grupo também abre sozinho
 * quando a URL aponta para o `id` dele (`#regras-meta`), para o link por âncora não
 * cair num painel escondido.
 */
export function GrupoRecolhivel({
  id,
  titulo,
  resumo,
  dica,
  rotuloDaDica,
  children,
}: {
  id: string;
  titulo: string;
  /** O estado em uma linha, visível com o grupo fechado — já traduzido. */
  resumo?: string;
  children: ReactNode;
} & ComDica) {
  const [aberto, setAberto] = useState(false);
  const idDoPainel = `${id}-painel`;

  useEffect(() => {
    const abrirSeForOAlvo = () => {
      if (window.location.hash === `#${id}`) setAberto(true);
    };
    abrirSeForOAlvo();
    window.addEventListener("hashchange", abrirSeForOAlvo);
    return () => window.removeEventListener("hashchange", abrirSeForOAlvo);
  }, [id]);

  return (
    <div id={id} className="flex scroll-mt-6 flex-col gap-3">
      <div className="flex items-center gap-1.5 rounded-md border bg-card pr-2 transition-colors hover:bg-muted/40 motion-reduce:transition-none">
        <button
          type="button"
          aria-expanded={aberto}
          aria-controls={idDoPainel}
          onClick={() => setAberto((valor) => !valor)}
          className="flex min-h-11 min-w-0 flex-1 items-center gap-2.5 rounded-md px-3 py-2 text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-hidden"
        >
          <CaretDown
            aria-hidden="true"
            className={`size-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none ${aberto ? "" : "-rotate-90"}`}
          />
          <span className="text-sm font-medium">{titulo}</span>
          {resumo ? (
            <span className="ml-auto min-w-0 truncate pl-2 text-xs text-muted-foreground">
              {resumo}
            </span>
          ) : null}
        </button>
        {dica ? <DicaDeAjuda rotulo={rotuloDaDica}>{dica}</DicaDeAjuda> : null}
      </div>
      <div id={idDoPainel} role="region" aria-label={titulo} hidden={!aberto}>
        {children}
      </div>
    </div>
  );
}
