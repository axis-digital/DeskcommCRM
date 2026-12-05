"use client";

import * as React from "react";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { Info } from "@/lib/ui/icons";
import { cn } from "@/lib/utils";

/**
 * `<Dica>` — o texto explicativo que não precisa estar sempre na tela.
 *
 * Um botão `ⓘ` de 24×24 px (área de toque de 44×44 px, desenhada por um
 * pseudo-elemento invisível, sem inflar o layout) que mostra `children` sob
 * demanda:
 *
 * - **Ponteiro fino (mouse):** Tooltip do Radix, que abre no hover E no foco do
 *   teclado. Quem navega por Tab também lê a dica.
 * - **Qualquer toque (`(any-pointer: coarse)`):** vira Popover, que abre no toque
 *   (e no clique/Enter) e fecha tocando fora. A consulta é `any-pointer`, não
 *   `pointer`: num notebook com tela sensível o ponteiro PRIMÁRIO é o mouse, e o
 *   Tooltip do Radix ignora toque — a dica ficaria inalcançável pelo dedo.
 *
 * `rotulo` é obrigatório e vira o `aria-label`: o botão só tem um ícone, e sem
 * nome acessível o leitor de tela anuncia "botão". Traduza-o com `t()`, assim como
 * o conteúdo — esta peça não tem texto próprio.
 *
 * A superfície é NEUTRA (`bg-popover`), diferente do `TooltipContent` padrão, que é
 * `bg-primary` (a cor da marca): texto corrido sobre a cor dos CTAs cansa a leitura e
 * disputa atenção com eles. Texto maior que ~240 caracteres é documentação, não dica.
 */

const CONSULTA_TOQUE = "(any-pointer: coarse)";

function assinarToque(aviso: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const consulta = window.matchMedia(CONSULTA_TOQUE);
  consulta.addEventListener("change", aviso);
  return () => consulta.removeEventListener("change", aviso);
}

function lerToque(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia(CONSULTA_TOQUE).matches;
}

/** No servidor e na hidratação o ponteiro é desconhecido: assume mouse. */
const toqueNoServidor = () => false;

export interface DicaProps {
  /** Nome acessível do botão (já traduzido). Obrigatório: o botão só tem ícone. */
  rotulo: string;
  children: React.ReactNode;
  className?: string;
}

export function Dica({ rotulo, children, className }: DicaProps) {
  const porToque = React.useSyncExternalStore(assinarToque, lerToque, toqueNoServidor);

  const gatilho = (
    <button
      type="button"
      aria-label={rotulo}
      className={cn(
        // 24×24 visível; o `after:` estende o alvo de toque a 44×44 sem ocupar espaço.
        "relative inline-flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors",
        "hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-500",
        "after:absolute after:top-1/2 after:left-1/2 after:size-11 after:-translate-x-1/2 after:-translate-y-1/2 after:content-['']",
        className,
      )}
    >
      <Info size={16} aria-hidden />
    </button>
  );

  const superficie = "max-w-xs border bg-popover text-popover-foreground break-words";

  if (porToque) {
    return (
      <Popover>
        <PopoverTrigger asChild>{gatilho}</PopoverTrigger>
        <PopoverContent className={cn(superficie, "w-auto p-3 text-sm")}>{children}</PopoverContent>
      </Popover>
    );
  }

  return (
    <TooltipProvider delayDuration={150}>
      <Tooltip>
        <TooltipTrigger asChild>{gatilho}</TooltipTrigger>
        <TooltipContent className={cn(superficie, "px-3 py-2 text-xs")}>{children}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
